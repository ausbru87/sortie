/* Service worker for the Project Tracker PWA.
 *
 * Strategy is deliberately freshness-first, because the classic PWA failure is
 * a cache-first shell that pins users to an old build forever. This app is on a
 * LAN and gets deployed often, so:
 *
 *   /api/**, /healthz   network only. Never cached -- stale project data shown
 *                       as if current is worse than an honest error.
 *   same-origin GET     network first, falling back to cache offline. Always
 *                       current when online, so a deploy cannot leave a phone
 *                       pinned to an old build.
 *   cross-origin        not intercepted. The Google Fonts CDN is the only one;
 *                       offline it simply falls back to system fonts, which the
 *                       CSS already handles.
 *
 * Bump VERSION for a structural change. Day-to-day it is not needed: navigation
 * is network-first and assets revalidate, so new deploys land on their own.
 */

const VERSION = 'pt-v1';
const SHELL_CACHE = `shell-${VERSION}`;
const ASSET_CACHE = `assets-${VERSION}`;

const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/manifest.webmanifest',
  '/brand/logos/favicon.svg',
  '/brand/logos/icon-192.png',
  '/brand/logos/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      // Individual puts so one missing file cannot fail the whole install.
      .then((cache) => Promise.all(SHELL.map((url) =>
        cache.add(url).catch((err) => console.warn('[sw] precache skipped', url, err.message)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function isApi(url) {
  return url.pathname.startsWith('/api/') || url.pathname === '/healthz';
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // let the fonts CDN be
  if (isApi(url)) return;                            // always live

  // Everything same-origin is network-first: always current when online, still
  // works offline. Stale-while-revalidate would paint faster, but it can serve
  // a one-load-old app.js against a freshly deployed index.html -- and on a LAN
  // the speed it buys is worth nothing next to that risk.
  const isNav = req.mode === 'navigate';
  const cacheName = isNav ? SHELL_CACHE : ASSET_CACHE;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          // Navigations are stored under "/" so any route can fall back to the
          // shell; the client router sorts out which view to show.
          caches.open(cacheName)
            .then((c) => c.put(isNav ? '/' : req, copy))
            .catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(isNav ? '/' : req);
        if (hit) return hit;
        return isNav ? offlineResponse() : new Response('', { status: 504, statusText: 'Offline' });
      })
  );
});

function offlineResponse() {
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>Offline</title>' +
    '<body style="font-family:system-ui;background:#131211;color:#f7f6ef;padding:2rem">' +
    '<h1 style="font-size:1.25rem">Offline</h1>' +
    '<p style="color:#a8a49b">The tracker is on your local network. Reconnect and reload.</p>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}
