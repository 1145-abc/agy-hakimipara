import { computeAdaptiveCursorPollIntervalMs } from '../src/desktop-cursor-backoff.js';
// Hagemi's floating desktop window. One frameless, transparent, always-on-top window covers the
// work area of one display, and her usual renderer runs inside it, loaded from the sidecar's own
// loopback server with its token, exactly like the side pane. Everything but her and her open
// panels lets the mouse through to whatever is underneath, decided at the OS level, so nothing in
// another app (Antigravity's plugin iframes included) can get in the way of clicking her.
// She never takes keyboard focus unless the chat or settings are open and want typing.
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, shell, Tray } from 'electron';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.HAGEMI_PANEL_PORT);
const token = process.env.HAGEMI_PANEL_TOKEN || '';
const hostPid = Number(process.env.HAGEMI_HOST_PID);
const dataDir = process.env.HAGEMI_DATA_DIR;
// Ctrl+Alt+H (⌃⌥H on macOS, where ⌘⌥H would hide other apps) shows or hides her. If another
// app holds it, the longer Ctrl+Alt+Shift+H is tried instead; the page asks which one won.
const SHORTCUTS = ['Control+Alt+H', 'Control+Alt+Shift+H'];
let shortcut = '';
const CAPTURE_WIDTH = 1920;

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('HAGEMI_PANEL_PORT is missing: the sidecar starts this window, not you.');
  app.exit(2);
}
const ORIGIN = `http://127.0.0.1:${port}`;
const PAGE = `${ORIGIN}/?host=desktop${token ? `&token=${encodeURIComponent(token)}` : ''}`;

app.setName('Hagemi');
if (dataDir) app.setPath('userData', join(dataDir, 'desktop-profile'));
if (process.platform === 'win32') app.setAppUserModelId('Hagemi.Pet');
// She animates while other windows have focus, so Chromium must not throttle her.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// Prevent transparent swapchain partial dirty-rect presentation and GPU SharedImage / MPO colour-space shifts from tinting the pet's stage bounding box over underlying glass UI.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('disable-accelerated-2d-canvas');
app.commandLine.appendSwitch('ui-disable-partial-swap');
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
  app.commandLine.appendSwitch('disable-features', 'DirectCompositionOverlays,DirectCompositionSoftwareOverlays,CanvasOopRasterization');
}

let win = null, tray = null, interactive = false, focused = false, shown = true;
// Her own "Hide for 1 hour" hides her inside a window that is still shown.
let petHidden = false;
let displayId = Number(process.env.HAGEMI_DESKTOP_DISPLAY) || null;
let labels = { show: 'Show Hagemi', hide: 'Hide Hagemi', chat: 'Chat with Hagemi…', settings: 'Settings…', display: 'Move to display', pause: 'Back to the side pane', shortcut: 'Show or hide' };

const display = () => screen.getAllDisplays().find(d => d.id === displayId) || screen.getPrimaryDisplay();
const alive = () => win && !win.isDestroyed();
const fromPage = event => alive() && event.sender === win.webContents;
const command = name => { if (alive()) win.webContents.send('hagemi:command', name); };

function fit() {
  if (!alive()) return;
  const { workArea } = display();
  // Windows may refuse to resize a fixed-size window between displays of different scale; it
  // takes the new bounds once resizing is allowed, and sometimes only on the second try.
  win.setResizable(true);
  win.setBounds(workArea);
  win.setBounds(workArea);
  win.setResizable(false);
}

function setVisible(visible) {
  if (!alive()) return;
  shown = visible;
  if (visible) win.showInactive(); else win.hide();
  buildTray();
}

// The tray, its menu and the shortcut: hide her if she is in sight, else bring her back, ending
// her own hide as well.
const inSight = () => shown && !petHidden;
function toggle() {
  if (inSight()) { setVisible(false); return; }
  setVisible(true);
  if (petHidden) command('unhide');
}

function create() {
  const { workArea } = display();
  win = new BrowserWindow({
    ...workArea,
    title: 'Hagemi', frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, thickFrame: false,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, show: false,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: {
      preload: join(HERE, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
      // Leave backgroundThrottling at its default: Electron's disable_hidden patch keeps Aura
      // thinking the widget stayed visible across win.hide()/showInactive(), leaving Windows'
      // Chrome_RenderWidgetHostHWND hidden so WM_MOUSEACTIVATE on the non-focusable parent returns
      // MA_NOACTIVATEANDEAT and discards clicks. Visible windows are not throttled for lacking focus.
      spellcheck: false, devTools: !!process.env.HAGEMI_DEVTOOLS,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // The page learns where the cursor is from pollCursor below, so mouse moves are not forwarded:
  // on Windows that would hook every mouse event in the system.
  win.setIgnoreMouseEvents(true);

  // Her page is the sidecar's; nothing else may load in this window. Her credits open in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => { if (!url.startsWith(`${ORIGIN}/`)) event.preventDefault(); });
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  // The sidecar may still be starting, or restarting after an update.
  win.webContents.on('did-fail-load', (_event, code) => { if (code !== -3) setTimeout(() => alive() && win.loadURL(PAGE), 2000); });
  win.webContents.on('render-process-gone', () => setTimeout(() => alive() && win.loadURL(PAGE), 1000));
  // A fresh page tells again whether she is hiding.
  win.webContents.on('did-start-navigation', (_event, _url, _inPage, isMainFrame) => { if (isMainFrame && petHidden) { petHidden = false; buildTray(); } });
  win.once('ready-to-show', () => { if (shown) win.showInactive(); });
  win.loadURL(PAGE);
  if (process.env.HAGEMI_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

// The cursor, wherever it is: she follows it with her eyes, and her page answers whether it is
// over her or one of her panels, which decides whether this window catches the mouse.
let lastPoint = { x: NaN, y: NaN }, lastSentAt = 0, lastMovedAt = 0;
let cachedIdleSec = 0, cachedIdleReadAt = 0;
export { computeAdaptiveCursorPollIntervalMs };
function pollCursor() {
  if (!alive() || !shown) return 250;
  const point = screen.getCursorScreenPoint(), bounds = win.getBounds(), now = Date.now();
  const moved = point.x !== lastPoint.x || point.y !== lastPoint.y;
  if (moved) lastMovedAt = now;
  if (now - cachedIdleReadAt >= 1000) {
    cachedIdleSec = powerMonitor.getSystemIdleTime();
    cachedIdleReadAt = now;
  }
  const margin = 140;
  const nearWindow = point.x >= bounds.x - margin && point.x <= bounds.x + bounds.width + margin
    && point.y >= bounds.y - margin && point.y <= bounds.y + bounds.height + margin;
  const nextInterval = computeAdaptiveCursorPollIntervalMs({
    shown,
    petHidden,
    interactive,
    focused,
    nearWindow,
    stationaryMs: lastMovedAt > 0 ? (now - lastMovedAt) : 0,
    idleSec: cachedIdleSec,
  });
  if (!moved && now - lastSentAt < 1000) return nextInterval;
  lastPoint = point;
  lastSentAt = now;
  win.webContents.send('hagemi:cursor', { x: point.x - bounds.x, y: point.y - bounds.y, idleMs: cachedIdleSec * 1000 });
  return nextInterval;
}

ipcMain.on('hagemi:interactive', (event, value) => {
  if (!fromPage(event) || !!value === interactive) return;
  interactive = !!value;
  win.setIgnoreMouseEvents(!interactive);
});

// Typing in the chat or settings needs focus; the rest of the time she must never steal it.
ipcMain.on('hagemi:focus', (event, value) => {
  if (!fromPage(event) || !!value === focused) return;
  focused = !!value;
  if (focused) {
    win.setFocusable(true);
    win.focus();
  } else {
    win.blur();
    win.setFocusable(false);
  }
});

ipcMain.on('hagemi:hidden', (event, value) => {
  if (!fromPage(event) || !!value === petHidden) return;
  petHidden = !!value;
  buildTray();
});

ipcMain.handle('hagemi:shortcut', () => shortcut);
ipcMain.on('hagemi:labels', (event, next) => {
  if (!fromPage(event)) return;
  for (const key of Object.keys(labels)) if (typeof next[key] === 'string' && next[key].length < 80) labels[key] = next[key];
  buildTray();
});

// One picture of the display she is on, for "Look at screen". She fades out of it first.
ipcMain.handle('hagemi:capture', async event => {
  if (!fromPage(event)) return null;
  const target = screen.getDisplayMatching(win.getBounds());
  const width = Math.min(CAPTURE_WIDTH, Math.round(target.size.width * target.scaleFactor));
  const height = Math.round((width * target.size.height) / target.size.width);
  // Some Linux compositors ignore opacity, so there she hides instead.
  const hide = process.platform === 'linux';
  if (hide) win.hide(); else win.setOpacity(0);
  try {
    await new Promise(resolve => setTimeout(resolve, 90));
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height }, fetchWindowIcons: false });
    const source = sources.find(s => String(s.display_id) === String(target.id)) || sources[0];
    if (!source || source.thumbnail.isEmpty()) return null;
    return { data: source.thumbnail.toJPEG(82).toString('base64'), width, height };
  } catch (error) {
    console.error(`capture failed: ${error.message}`);
    return null;
  } finally {
    if (alive()) { if (!hide) win.setOpacity(1); else if (shown) win.showInactive(); }
  }
});

function moveTo(id) {
  displayId = id;
  fit();
  if (alive()) win.webContents.send('hagemi:display', id);
  buildTray();
}

function trayIcon() {
  const candidates = [
    process.env.HAGEMI_TRAY_ICON || '',
    join(HERE, '..', 'assets', 'hagemi-logo.png'),
    join(HERE, '..', 'assets', 'logo.png'),
    join(HERE, '..', 'assets', 'author-avatar.jpg'),
  ].filter(Boolean);
  const file = candidates.find(candidate => existsSync(candidate)) || '';
  const image = file ? nativeImage.createFromPath(file) : nativeImage.createEmpty();
  return image.isEmpty() ? image : image.resize({ width: process.platform === 'darwin' ? 18 : 16, height: process.platform === 'darwin' ? 18 : 16, quality: 'best' });
}

function buildTray() {
  if (!tray) return;
  const displays = screen.getAllDisplays();
  const current = display().id;
  const template = [
    { label: inSight() ? labels.hide : labels.show, accelerator: shortcut || undefined, click: toggle },
    { type: 'separator' },
    { label: labels.chat, click: () => { setVisible(true); command('chat'); } },
    { label: labels.settings, click: () => { setVisible(true); command('settings'); } },
  ];
  if (displays.length > 1) {
    template.push({
      label: labels.display,
      submenu: displays.map((d, index) => ({ label: `${index + 1}: ${d.size.width}×${d.size.height}`, type: 'radio', checked: d.id === current, click: () => moveTo(d.id) })),
    });
  }
  template.push({ type: 'separator' }, { label: labels.pause, click: () => command('pause') });
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

// Leave with the sidecar: it stops when Antigravity closes, the plugin is disabled, or it restarts
// to finish an update, and the new one starts a fresh window.
function watchHost() {
  if (!Number.isInteger(hostPid) || hostPid <= 1) return;
  setInterval(() => {
    try { process.kill(hostPid, 0); } catch (error) { if (error.code === 'ESRCH') app.quit(); }
  }, 2000);
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') app.dock?.hide();
  create();
  tray = new Tray(trayIcon());
  tray.setToolTip('Hagemi');
  tray.on('click', toggle);
  buildTray();
  for (const candidate of SHORTCUTS) {
    try { if (globalShortcut.register(candidate, toggle)) { shortcut = candidate; break; } } catch { /* Taken; try the next. */ }
  }
  // All taken: the tray still works.
  buildTray();
  for (const change of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(change, () => { fit(); buildTray(); });
  const scheduleCursorTick = () => {
    const waitMs = pollCursor() || 64;
    setTimeout(scheduleCursorTick, waitMs);
  };
  scheduleCursorTick();
  watchHost();
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
