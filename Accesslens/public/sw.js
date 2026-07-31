/* ====================================================================
   ACCESSLENS – sw.js (v2)
   Network-first with stale-while-revalidate for static assets.
   API routes are never cached. Background sync ready.
   ==================================================================== */

const CACHE_NAME    = 'accesslens-v2';
const OFFLINE_URL   = '/index.html';

const PRECACHE = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.json',
];

// ── Install: pre-cache shell ────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

// ── Activate: remove old caches ─────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// ── Fetch: network-first, fallback to cache ─────────────
self.addEventListener('fetch', event => {
  const { request } = event;

  // Never intercept: non-GET, API, CDN scripts
  if (request.method !== 'GET')            return;
  if (request.url.includes('/api/'))        return;
  if (request.url.includes('cdn.jsdelivr')) return;
  if (request.url.includes('unpkg.com'))    return;
  if (request.url.includes('nominatim'))    return;
  if (request.url.includes('osrm'))         return;
  if (request.url.includes('openstreetmap')) return;

  event.respondWith(
    fetch(request)
      .then(res => {
        // Cache valid responses dynamically
        if (res && res.status === 200 && res.type === 'basic') {
          const resClone = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, resClone));
        }
        return res;
      })
      .catch(async () => {
        // Offline fallback: try cache, then offline page
        const cached = await caches.match(request);
        if (cached) return cached;
        // For navigation requests, return the app shell
        if (request.destination === 'document') {
          return caches.match(OFFLINE_URL);
        }
        return new Response('Offline', { status: 503 });
      })
  );
});

// ── Background Sync (for queued SOS when offline) ──────
self.addEventListener('sync', event => {
  if (event.tag === 'sos-sync') {
    event.waitUntil(handleSOSSync());
  }
});

async function handleSOSSync() {
  // Placeholder: in a full implementation, read from IndexedDB and retry POST /api/sos
  console.log('[SW] Background sync: sos-sync fired');
}

// ── Push Notifications (stub) ───────────────────────────
self.addEventListener('push', event => {
  const data = event.data?.json() || { title: 'AccessLens', body: 'Alert' };
  event.waitUntil(
    self.registration.showNotification(data.title || 'AccessLens', {
      body:    data.body || 'Check the app for updates.',
      icon:    '/manifest.json',
      badge:   '/manifest.json',
      vibrate: [200, 100, 200],
      tag:     'accesslens-push',
    })
  );
});
