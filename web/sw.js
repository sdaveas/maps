/* maps service worker: app-shell cache only. Never caches
   /tiles/, /traffic/, /valhalla/, /nominatim/, /lookup/, /tts/, /ash/ or /history/ responses, Range or no-store requests. */
const CACHE = 'maps-shell-v54-2027-01-01';
const PRECACHE = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './polyline6.js',
  './manifest.webmanifest',
  './style.json',
  './style-dark.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './vendor/maplibre-gl.css',
  './vendor/maplibre-gl.mjs',
  './vendor/maplibre-gl-worker.mjs',
  './vendor/pmtiles.js',
  './vendor/sprites/light.json',
  './vendor/sprites/light.png',
  './vendor/sprites/light@2x.json',
  './vendor/sprites/light@2x.png',
  './vendor/fonts/Noto%20Sans%20Regular/0-255.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/256-511.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/512-767.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/768-1023.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/7936-8191.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/8192-8447.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/0-255.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/256-511.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/512-767.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/768-1023.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/7936-8191.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/8192-8447.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/0-255.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/256-511.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/512-767.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/768-1023.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/7936-8191.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/8192-8447.pbf',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Add individually so one missing optional asset (e.g. icons not yet
      // generated) cannot fail the whole install.
      await Promise.allSettled(PRECACHE.map((u) => cache.add(u)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never intercept cross-origin
  if (
    url.pathname.startsWith('/tiles/') ||
    url.pathname.startsWith('/traffic/') ||
    url.pathname.startsWith('/valhalla/') ||
    url.pathname.startsWith('/nominatim/') ||
    url.pathname.startsWith('/lookup/') ||
    url.pathname.startsWith('/tts/') ||
    url.pathname.startsWith('/ash/') ||
    url.pathname.startsWith('/history/')
  ) return; // never cache/help API or tile responses
  if (request.headers.has('range') || request.cache === 'no-store') return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const network = await fetch(request);
        if (network.ok) cache.put(request, network.clone());
        return network;
      } catch (err) {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        if (request.mode === 'navigate') {
          const fallback = await cache.match('./index.html');
          if (fallback) return fallback;
        }
        throw err;
      }
    })(),
  );
});
