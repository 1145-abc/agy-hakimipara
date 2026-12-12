// Her home in the side pane. Antigravity 2.33 stopped opening the window's DevTools port unless
// the app is started with --remote-debugging-port, so the floating pet cannot get in by default.
// A sidecar web view is the documented way for a plugin to show UI: the host serves this page in
// an iframe through a token-checked gateway, and the same renderer runs in it. Messages travel as
// plain HTTP instead of the DevTools binding: long polls one way, posts the other, which needs
// nothing from the gateway beyond ordinary requests.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
const MAX_BODY = 65536;
// A chat message may carry one screenshot of the screen, taken by the desktop window.
const MAX_SEND_BODY = 8 * 1024 * 1024;
const HOSTS = new Set(['pane', 'desktop']);
const MAX_QUEUE = 200;
// Superseded by the next one, so only the latest is worth delivering.
const LATEST_ONLY = new Set(['facts', 'heartbeat']);

function reply(res, status, type, body, cache = 'no-store') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

const sameToken = (provided, expected) => {
  const a = Buffer.from(String(provided || '')), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export class PanelServer {
  // files: { page(), script(host), preload(), art(name) } returning strings, or null when missing.
  // host: 'pane' for the side pane, 'desktop' for the floating desktop window.
  constructor({ port, token = '', host = '127.0.0.1', files, onMessage, onAdmin = null, log = () => {}, holdMs = 20000, dropAfterMs = 45000, now = Date.now }) {
    Object.assign(this, { port, token, host, files, onMessage, onAdmin, log, holdMs, dropAfterMs, now });
    this.instance = randomUUID();
    this.clients = new Map();
  }

  start() {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => { if (!res.headersSent) reply(res, 400, 'application/json', '{"error":"bad request"}'); else res.end(); });
    });
    this.sweeper = setInterval(() => this.dropStale(), 15000);
    this.sweeper.unref?.();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      // Loopback only: remote viewers come through the host's gateway, which checks them first.
      this.server.listen(this.port, this.host, () => { this.server.off('error', reject); resolve(this.server.address().port); });
    });
  }

  async stop() {
    clearInterval(this.sweeper);
    for (const client of this.clients.values()) this.drop(client);
    await new Promise(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  authorized(req, url) {
    if (!this.token) return true;
    return sameToken(req.headers['x-sidecar-token'], this.token) || sameToken(url.searchParams.get('token'), this.token);
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET') {
      // Only the page and her art are served without a token: nothing in them is yours.
      if (url.pathname === '/') return reply(res, 200, 'text/html; charset=utf-8', this.files.page());
      if (url.pathname === '/pet.js') {
        const host = HOSTS.has(url.searchParams.get('host')) ? url.searchParams.get('host') : 'pane';
        return reply(res, 200, 'text/javascript; charset=utf-8', this.files.script(host));
      }
      if (url.pathname === '/preload.js') return reply(res, 200, 'text/javascript; charset=utf-8', this.files.preload?.() || '');
      if (url.pathname === '/art') {
        const data = this.files.art(url.searchParams.get('name'));
        return data ? reply(res, 200, 'text/plain; charset=utf-8', data, 'no-cache') : reply(res, 404, 'text/plain', '');
      }
      if (url.pathname === '/admin/status' && typeof this.onAdmin === 'function') {
        if (!this.authorized(req, url)) return reply(res, 401, 'application/json', '{"error":"unauthorized"}');
        const out = await this.onAdmin({ method: 'GET', action: 'status' });
        return reply(res, 200, 'application/json; charset=utf-8', JSON.stringify(out ?? { ok: true }));
      }
      return reply(res, 404, 'text/plain', 'not found');
    }
    if (req.method !== 'POST') return reply(res, 405, 'application/json', '{"error":"method not allowed"}');
    if (!this.authorized(req, url)) return reply(res, 401, 'application/json', '{"error":"unauthorized"}');
    if (url.pathname === '/admin/action' && typeof this.onAdmin === 'function') {
      const body = await readJson(req, MAX_SEND_BODY);
      const out = await this.onAdmin({ method: 'POST', ...body });
      return reply(res, 200, 'application/json; charset=utf-8', JSON.stringify(out ?? { ok: true }));
    }
    if (url.pathname !== '/send' && url.pathname !== '/events') return reply(res, 404, 'application/json', '{"error":"not found"}');
    const body = await readJson(req, url.pathname === '/send' ? MAX_SEND_BODY : MAX_BODY);
    if (!CLIENT_ID.test(String(body.client))) return reply(res, 400, 'application/json', '{"error":"bad client"}');
    const client = this.client(body.client);
    if (url.pathname === '/send') {
      const message = body.message;
      if (message && typeof message === 'object' && typeof message.type === 'string') {
        if (message.type === 'ready') {
          client.ready = true;
          client.host = HOSTS.has(message.host) ? message.host : 'pane';
        }
        this.onMessage(message, client);
      }
      return reply(res, 200, 'application/json', '{}');
    }
    return this.poll(client, Number(body.cursor) || 0, req, res);
  }

  client(id) {
    let client = this.clients.get(id);
    if (!client) {
      client = { id, transport: this, host: 'pane', ready: false, closed: false, queue: [], seq: 0, waiter: null, seenAt: this.now() };
      this.clients.set(id, client);
    }
    client.seenAt = this.now();
    return client;
  }

  // Answers at once when something is queued, otherwise holds the request until something is.
  poll(client, cursor, req, res) {
    client.queue = client.queue.filter(item => item.seq > cursor);
    client.waiter?.([]);
    const answer = items => {
      if (client.waiter !== answer) return;
      client.waiter = null;
      clearTimeout(timer);
      client.seenAt = this.now();
      reply(res, 200, 'application/json', JSON.stringify({ instance: this.instance, messages: items }));
    };
    client.waiter = answer;
    const timer = setTimeout(() => answer(client.queue), client.queue.length ? 0 : this.holdMs);
    res.on('close', () => { if (client.waiter === answer) { client.waiter = null; clearTimeout(timer); } });
  }

  post(client, message) {
    if (client.closed) return;
    if (LATEST_ONLY.has(message.t)) client.queue = client.queue.filter(item => !LATEST_ONLY.has(item.message.t));
    client.queue.push({ seq: ++client.seq, message });
    if (client.queue.length > MAX_QUEUE) client.queue.splice(0, client.queue.length - MAX_QUEUE);
    client.waiter?.(client.queue);
  }

  broadcast(message) {
    for (const client of this.clients.values()) if (client.ready) this.post(client, message);
  }

  // The page reloads itself, which boots a fresh pet: used when her WebGL context dies.
  remount(client) { this.post(client, { t: 'reload' }); }

  get count() { return this.clients.size; }

  drop(client) {
    client.closed = true;
    client.ready = false;
    client.waiter?.([]);
    this.clients.delete(client.id);
  }

  // A closed pane stops polling; forget it rather than queue for it forever.
  dropStale() {
    const now = this.now();
    for (const client of this.clients.values()) if (!client.waiter && now - client.seenAt > this.dropAfterMs) this.drop(client);
  }
}


// The page the host frames in its side pane, and the floating desktop window loads with
// ?host=desktop. The gateway checks every request, so the token from the page's own address is
// passed on to each one rather than relying on a cookie.
export function panelPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hagemi</title>
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }
#note { position: fixed; left: 20px; right: 20px; top: 50%; transform: translateY(-50%); display: none; text-align: center;
  font: 500 13px/1.55 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; color: var(--foreground, #6b5b95); opacity: 0.85; }
#note.show { display: block; }
/* While she floats elsewhere, the pane keeps a little card instead of a second her. */
#card { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(270px, calc(100vw - 28px)); display: none;
  box-sizing: border-box; padding: 14px 16px 16px; border-radius: 20px; text-align: center; color: var(--foreground, #4c3b78);
  background: linear-gradient(165deg, rgba(196, 181, 253, 0.22), rgba(251, 207, 232, 0.16)); border: 1px solid rgba(167, 139, 250, 0.38);
  box-shadow: 0 10px 30px rgba(76, 29, 149, 0.12); font: 500 12.5px/1.5 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; }
#card.show { display: block; }
#card .sky { position: relative; height: 136px; margin: -4px auto 4px; }
#card .pet { position: absolute; left: 50%; bottom: 14px; height: 118px; transform: translateX(-50%); animation: hagemi-bob 3.2s ease-in-out infinite; filter: drop-shadow(0 4px 6px rgba(76, 29, 149, 0.18)); }
#card .shadow { position: absolute; left: 50%; bottom: 4px; width: 58px; height: 9px; margin-left: -29px; border-radius: 50%; background: rgba(91, 33, 182, 0.16); animation: hagemi-shadow 3.2s ease-in-out infinite; }
#card .spark { position: absolute; color: #a78bfa; font-size: 13px; animation: hagemi-twinkle 2.4s ease-in-out infinite; }
#card .spark:nth-of-type(1) { left: 18%; top: 22%; }
#card .spark:nth-of-type(2) { right: 16%; top: 12%; animation-delay: .8s; color: #f472b6; font-size: 10px; }
#card .spark:nth-of-type(3) { right: 22%; top: 58%; animation-delay: 1.5s; font-size: 9px; }
#card b { display: block; font-size: 14px; margin-bottom: 3px; }
#card p { margin: 0 0 12px; opacity: 0.82; }
#card .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 7px; }
#card button { font: inherit; font-weight: 600; color: inherit; cursor: pointer; padding: 6px 13px; border-radius: 999px;
  border: 1px solid rgba(167, 139, 250, 0.45); background: rgba(167, 139, 250, 0.16); transition: background .15s, transform .15s; }
#card button:hover { background: rgba(167, 139, 250, 0.3); transform: translateY(-1px); }
#card button:focus-visible { outline: 2px solid #8b5cf6; outline-offset: 2px; }
#card button.quiet { background: transparent; border-color: transparent; opacity: 0.8; font-weight: 500; }
#card button.quiet:hover { background: rgba(167, 139, 250, 0.14); }
@keyframes hagemi-bob { 0%, 100% { transform: translate(-50%, 0); } 50% { transform: translate(-50%, -8px); } }
@keyframes hagemi-shadow { 0%, 100% { transform: scaleX(1); opacity: 1; } 50% { transform: scaleX(0.8); opacity: 0.6; } }
@keyframes hagemi-twinkle { 0%, 100% { opacity: 0.2; transform: scale(0.8); } 50% { opacity: 1; transform: scale(1.15); } }
@media (prefers-reduced-motion: reduce) { #card .pet, #card .shadow, #card .spark { animation: none; } }
</style>
</head>
<body>
<div id="note" role="status" aria-live="polite"></div>
<div id="card" role="status" aria-live="polite"><div class="sky"><span class="spark">✦</span><span class="spark">✦</span><span class="spark">✧</span><img class="pet" alt=""><div class="shadow"></div></div><b></b><p></p><div class="actions"></div></div>
<script>
(() => {
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const host = params.get('host') === 'desktop' ? 'desktop' : 'pane';
  const withToken = (path, extra = '') => path + (token ? '?token=' + encodeURIComponent(token) + (extra ? '&' + extra : '') : (extra ? '?' + extra : ''));
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-Sidecar-Token'] = token;
  const client = crypto.randomUUID();
  const post = (path, body) => fetch(withToken(path), { method: 'POST', headers, body: JSON.stringify(body) });
  const note = document.getElementById('note');
  const card = document.getElementById('card');
  const say = text => { note.textContent = text || ''; note.classList.toggle('show', !!text); };
  const pending = [];
  const deliver = message => { if (window.__hagemiPet) window.__hagemiPet.receive(message); else pending.push(message); };
  const flush = setInterval(() => { if (window.__hagemiPet) { clearInterval(flush); for (const item of pending.splice(0)) window.__hagemiPet.receive(item); } }, 50);

  // What the renderer sends. Art comes straight from the server; the rest goes to the sidecar.
  window.__hagemiCall = json => {
    let message;
    try { message = JSON.parse(json); } catch { return; }
    if (message.type === 'art') {
      fetch(withToken('/art', 'name=' + encodeURIComponent(message.name)))
        .then(response => (response.ok ? response.text() : '')).catch(() => '')
        .then(data => deliver({ t: 'art', name: message.name, data: data || null }));
      return;
    }
    post('/send', { client, message }).catch(() => {});
  };

  // She floats somewhere else: a little card with what she is up to and a few shortcuts.
  function showCard(message) {
    const info = message.card || {};
    card.querySelector('b').textContent = info.title || '';
    card.querySelector('p').textContent = info.text || message.text || '';
    const actions = card.querySelector('.actions');
    actions.replaceChildren();
    for (const item of info.actions || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.label;
      if (item.quiet) button.className = 'quiet';
      button.addEventListener('click', () => post('/send', { client, message: { type: 'desktop', action: item.action } }).catch(() => {}));
      actions.appendChild(button);
    }
    const image = card.querySelector('.pet');
    if (!image.src) fetch(withToken('/art', 'name=' + (message.where === 'desktop' ? 'float' : 'idle'))).then(r => (r.ok ? r.text() : '')).then(data => { if (data) image.src = 'data:image/webp;base64,' + data; }).catch(() => {});
    card.classList.add('show');
  }

  let instance = null, cursor = 0, failures = 0, away = false, offline = '';
  function handle(message) {
    if (message.t === 'reload') { location.reload(); return false; }
    if (message.t === 'elsewhere') {
      // One of her is plenty.
      away = true;
      window.__hagemiPet?.dispose();
      window.__hagemiPet = null;
      if (message.card) showCard(message); else say(message.text);
      return true;
    }
    if (message.t === 'hello') offline = message.ui?.panel_offline || offline;
    deliver(message);
    return true;
  }
  async function poll() {
    for (;;) {
      try {
        const response = await post('/events', { client, cursor });
        if (!response.ok) throw new Error('status ' + response.status);
        const data = await response.json();
        // A new sidecar process: start over with a fresh pet rather than talk past each other.
        if ((instance && data.instance !== instance) || (failures && !away && !window.__hagemiPet)) { location.reload(); return; }
        instance = data.instance;
        if (failures) { failures = 0; if (!away) say(''); }
        for (const item of data.messages) {
          cursor = item.seq;
          if (!handle(item.message)) return;
        }
      } catch {
        failures++;
        if (failures === 3 && !away && host === 'pane') say(offline || 'Reconnecting…');
        await new Promise(resolve => setTimeout(resolve, Math.min(5000, 400 * 2 ** failures)));
      }
    }
  }
  // The host's own helper for sidecar pages: theme colours, and app shortcuts while she has focus.
  // The desktop window is not a sidecar page and has no host to help.
  if (host === 'pane') {
    // The host sends its colours when it opens the pane and when its theme changes, never after
    // the page reloads itself (her coming back from the desktop, an update), which would leave the
    // pane light. So the page keeps the last ones for its next load.
    const THEME = 'hagemi-theme';
    const applyTheme = vars => { for (const [key, value] of Object.entries(vars || {})) if (key.startsWith('--')) document.documentElement.style.setProperty(key, String(value)); };
    try { applyTheme(JSON.parse(sessionStorage.getItem(THEME) || 'null')); } catch { /* No storage: the host's colours come when they change. */ }
    window.addEventListener('message', event => {
      if (event.source !== window.parent || event.data?.type !== 'theme-change') return;
      try { sessionStorage.setItem(THEME, JSON.stringify(event.data.payload?.cssVariables || {})); } catch { /* As above. */ }
    });
    const preload = document.createElement('script');
    preload.src = withToken('/preload.js');
    document.head.appendChild(preload);
  }
  const script = document.createElement('script');
  script.src = withToken('/pet.js', 'host=' + host);
  script.onload = poll;
  script.onerror = () => { if (host === 'pane') say('Hagemi could not load. Try reopening this pane.'); setTimeout(() => location.reload(), 5000); };
  document.head.appendChild(script);
})();
</script>
</body>
</html>`;
}
