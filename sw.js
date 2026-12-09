// Offline support. The whole app shell is cached as ONE versioned set on install,
// and served cache-first, so a launch with no signal always gets a complete,
// matching set of files (never half old, half new).
//
// When you change any app file, bump VERSION. The new version downloads in the
// background, then the app shows "Show Ledger updated — Reload" (it never reloads
// itself in the middle of a deal).

const VERSION = 'show-ledger-v5';
const RUNTIME = 'show-ledger-runtime'; // fonts + hotlinked reference images; survives app updates
const SHELL = [
  './',
  './index.html',
  './css/app.css',
  './js/app.js',
  './js/sheets.js',
  './js/sheets-more.js',
  './js/components.js',
  './js/store.js',
  './js/db.js',
  './js/ledger.js',
  './js/money.js',
  './js/ui.js',
  './js/images.js',
  './js/demo.js',
  './js/events.js',
  './js/sync.js',
  './js/config.js',
  './icons/logo.png',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];
const SHELL_URLS = new Set(SHELL.map((u) => new URL(u, self.location).href));
// Opening the app itself (the Home Screen icon, a reload) gets the cached shell.
// Other pages here, like tests.html or README.md, load normally from the network.
const APP_PAGES = new Set(['./', './index.html'].map((u) => new URL(u, self.location).pathname));
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700;800&family=Inter:wght@400;500;600;700&display=swap';
const IMAGE_HOSTS = ['assets.tcgdex.net', 'images.pokemontcg.io', 'i.ebayimg.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // addAll is all-or-nothing: a flaky connection can't leave a partial set.
    await cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
    try {
      const rt = await caches.open(RUNTIME);
      if (!(await rt.match(FONT_CSS))) {
        const r = await fetch(FONT_CSS, { mode: 'cors' });
        if (r.ok) await rt.put(FONT_CSS, r);
      }
    } catch { /* fonts are optional; system fonts are used offline */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== VERSION && k !== RUNTIME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate') {
      if (APP_PAGES.has(url.pathname)) event.respondWith(fromShell('./index.html', req));
      return;
    }
    const clean = url.origin + url.pathname;
    if (SHELL_URLS.has(clean)) {
      event.respondWith(fromShell(clean, req));
    }
    return; // anything else (tests.html, backups) goes to the network
  }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(req, RUNTIME));
    return;
  }

  if (req.destination === 'image' && IMAGE_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(req, RUNTIME));
  }
  // Image search APIs and pasted links always go straight to the network.
});

// On this computer (localhost) files change constantly while the app is being built,
// so there the network wins and the cache is only the offline fallback. On the real
// site, the cache wins, so a launch with no signal is instant and consistent.
const DEV = ['localhost', '127.0.0.1'].includes(self.location.hostname);

async function fromShell(key, req) {
  const cache = await caches.open(VERSION);
  if (DEV) {
    try {
      // (A navigation Request can't be re-sent with options, so use its URL.)
      const res = await fetch(req.mode === 'navigate' ? req.url : req, { cache: 'no-store' });
      if (res && res.ok && req.mode !== 'navigate') cache.put(key, res.clone());
      return res;
    } catch { /* offline: fall back to the cache */ }
  }
  const cached = await cache.match(key, { ignoreSearch: true });
  if (cached) return cached;
  try {
    return await fetch(req);
  } catch {
    return new Response('Offline and not cached yet.', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
    return res;
  } catch {
    return new Response('', { status: 504 });
  }
}
