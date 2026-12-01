// RADAR Service Worker — Offline App Shell & Immutable Asset Caching
// Las llamadas a /api/* y /uploads/* NUNCA se cachean aquí; la persistencia y
// sincronización offline del inventario se gestionan en IndexedDB.
const SHELL_CACHE = 'radar-shell-v2';
const ASSETS_CACHE = 'radar-assets-v2';

const CORE_SHELL_URLS = [
  '/',
  '/manifest-inv.json',
  '/manifest-office.json',
  '/manifest.json',
  '/icon-yard-192.png',
  '/icon-yard-512.png',
  '/icon-yard-maskable-512.png',
  '/icon-yard-180.png',
  '/icon-yard-192.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      Promise.allSettled(
        CORE_SHELL_URLS.map((url) =>
          fetch(url, { cache: 'no-cache' })
            .then((res) => {
              if (res && res.ok) return cache.put(url, res);
              return undefined;
            })
            .catch(() => undefined),
        ),
      ),
    ),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  const allowedCaches = new Set([SHELL_CACHE, ASSETS_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => !allowedCaches.has(key))
          .map((key) => caches.delete(key)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

const isImmutableAsset = (pathname) => pathname.startsWith('/assets/');

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/') || url.pathname === '/sw.js') {
    return;
  }

  // 1. Navegación SPA (/, /inv, etc.): Network-First con respaldo offline al App Shell cacheado
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok) {
            const copy = networkResponse.clone();
            const rootCopy = networkResponse.clone();
            caches.open(SHELL_CACHE).then((cache) => {
              void cache.put(url.pathname, copy);
              void cache.put('/', rootCopy);
            });
          }
          return networkResponse;
        })
        .catch(async () => {
          const cache = await caches.open(SHELL_CACHE);
          const exact = await cache.match(url.pathname);
          if (exact) return exact;
          const fallback = await cache.match('/');
          if (fallback) return fallback;
          return new Response(
            '<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RADAR Sin Conexión</title><body style="font-family:system-ui;background:#0b1437;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;text-align:center;"><div><h2>Sin conexión</h2><p>Conéctate una vez a internet para guardar la app en tu dispositivo y usarla sin señal.</p></div></body></html>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
          );
        }),
    );
    return;
  }

  // 2. Bundles de Vite con hash (/assets/*): Cache-First
  if (isImmutableAsset(url.pathname)) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok) {
          void cache.put(request, networkResponse.clone());
        }
        return networkResponse;
      }),
    );
    return;
  }

  // 3. Otros recursos estáticos locales (manifests, íconos): Stale-While-Revalidate
  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const networkPromise = fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok) {
            void cache.put(request, networkResponse.clone());
          }
          return networkResponse;
        })
        .catch(() => null);
      if (cached) return cached;
      const fresh = await networkPromise;
      return fresh || new Response('', { status: 503 });
    }),
  );
});
