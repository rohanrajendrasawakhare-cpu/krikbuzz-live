// Service worker (PWA bonus). Caches the app shell for offline use and keeps the
// latest scorecard snapshot so the scoreboard still renders with no network.
const SHELL = 'kb-shell-v3';
const DATA = 'kb-data-v3';
const SHELL_ASSETS = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.json'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.pathname.startsWith('/ws')) return; // never intercept websockets

  // Network-first for the match snapshot; fall back to the last good copy offline.
  if (url.pathname === '/api/matches/demo') {
    e.respondWith(
      fetch(request)
        .then((res) => { const copy = res.clone(); caches.open(DATA).then((c) => c.put(request, copy)); return res; })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Other API calls: network only (live data; no stale answers).
  if (url.pathname.startsWith('/api/')) return;

  // App shell: network-first so updates always arrive when online, with a
  // cache fallback that keeps the app working offline (PWA bonus).
  e.respondWith(
    fetch(request)
      .then((res) => { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(request, copy)); return res; })
      .catch(() => caches.match(request).then((hit) => hit || caches.match('/index.html')))
  );
});
