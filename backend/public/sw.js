// Service Worker Ingenium — cache del shell para modo offline.
// Estrategia:
//   - Precache del shell al instalar (index.html, app.html, CSS, módulos JS).
//   - Navegación: network-first con fallback a app.html cacheado (SPA shell).
//   - Archivos del sistema (JS/CSS, mismo origen): se guardan POR VERSIÓN desplegada. El
//     servidor manda el identificador de versión (X-Ingenium-Build) en cada respuesta; al
//     abrir o recargar la página (que siempre va a la red) se compara: si es la misma, los
//     archivos salen del navegador sin consultar; si cambió, se descartan todos y se bajan
//     de nuevo. Así carga rápido sin mezclar archivos de dos versiones.
//   - CDNs (tailwind, fonts, xlsx, chart.js): stale-while-revalidate.
//   - API (/api, /auth, /webhooks): NUNCA cachear — se deja a fetch normal.
//     Cuando no hay red, la cola local de sync-queue.js se encarga.

const VERSION = 'ingenium-v4-build';
const SHELL_CACHE = `${VERSION}-shell`;
const ASSETS_CACHE = `${VERSION}-assets`;
const CDN_CACHE = `${VERSION}-cdn`;
const META_CACHE = `${VERSION}-meta`;
const BUILD_HEADER = 'x-ingenium-build';

const SHELL_ASSETS = [
  './',
  './index.html',
  './app.html',
  './assets/css/custom.css',
  './src/config/theme.js',
  './src/core/api.js',
  './src/core/audit.js',
  './src/core/auth.js',
  './src/core/backup.js',
  './src/core/crypto.js',
  './src/core/db.js',
  './src/core/events.js',
  './src/core/filter-state.js',
  './src/core/format.js',
  './src/core/notifications.js',
  './src/core/pdf.js',
  './src/core/router.js',
  './src/core/schema.js',
  './src/core/seed.js',
  './src/core/sync-queue.js',
  './src/core/xlsx.js',
  './src/components/empty-state.js',
  './src/components/modal.js',
  './src/components/sidebar.js',
  './src/components/topbar.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // addAll falla si uno solo falla; usamos Promise.allSettled tolerante.
      await Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => !k.startsWith(VERSION))
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

function isApiRequest(url) {
  return (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/webhooks/') ||
    url.pathname.startsWith('/images/')
  );
}

function isCdnRequest(url) {
  return (
    url.hostname === 'cdn.tailwindcss.com' ||
    url.hostname === 'cdn.jsdelivr.net' ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com'
  );
}

async function cacheFirst(event, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(event.request);
  if (cached) {
    // Refresh en background sin bloquear
    event.waitUntil(
      fetch(event.request)
        .then((res) => {
          if (res && res.ok) cache.put(event.request, res.clone());
        })
        .catch(() => null),
    );
    return cached;
  }
  try {
    const res = await fetch(event.request);
    if (res && res.ok) cache.put(event.request, res.clone());
    return res;
  } catch (err) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

// Network-first para JS/CSS del mismo origen: SIEMPRE trae la última versión
// cuando hay internet (evita servir módulos viejos que rompen contra otros nuevos,
// p. ej. un repo cacheado sin una función que el módulo nuevo ya usa). El caché
// queda solo como respaldo offline.
async function networkFirstAsset(event, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(event.request);
    if (res && res.ok) cache.put(event.request, res.clone());
    return res;
  } catch (err) {
    const cached = await cache.match(event.request);
    return cached || new Response('', { status: 504, statusText: 'Offline' });
  }
}

// ---- Versión desplegada ----
let _build; // undefined = todavía no leída; null = desconocida
async function getBuild() {
  if (_build !== undefined) return _build;
  try {
    const r = await (await caches.open(META_CACHE)).match('/__build');
    _build = r ? await r.text() : null;
  } catch { _build = null; }
  return _build;
}
async function setBuild(id) {
  _build = id;
  try { await (await caches.open(META_CACHE)).put('/__build', new Response(id)); } catch { /* noop */ }
}

// Guarda todos los archivos del sistema de la versión actual (lista que da el servidor),
// para que las pantallas que todavía no se abrieron también carguen al instante.
async function precacheBuild(build) {
  try {
    const res = await fetch('/asset-manifest.json', { cache: 'no-store' });
    if (!res.ok) return;
    const man = await res.json();
    if (!man || man.build !== build || !Array.isArray(man.files)) return;
    const cache = await caches.open(ASSETS_CACHE);
    const files = man.files.slice();
    const worker = async () => {
      while (files.length) {
        const url = files.shift();
        try {
          if ((await getBuild()) !== build) return; // cambió la versión en el medio
          if (await cache.match(url)) continue;
          const r = await fetch(url);
          if (r.ok && r.headers.get(BUILD_HEADER) === build && (await getBuild()) === build) await cache.put(url, r);
        } catch { /* se guardará cuando se use */ }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  } catch { /* noop */ }
}

// Archivo del sistema: del navegador si ya está guardado para la versión actual; si no, de
// la red (y se guarda solo si es de esa misma versión).
async function buildAsset(event) {
  const build = await getBuild();
  if (!build) return networkFirstAsset(event, ASSETS_CACHE); // servidor sin versión: como antes
  const cache = await caches.open(ASSETS_CACHE);
  const cached = await cache.match(event.request);
  if (cached) return cached;
  try {
    const res = await fetch(event.request);
    if (res && res.ok && res.headers.get(BUILD_HEADER) === build && (await getBuild()) === build) {
      cache.put(event.request, res.clone());
    }
    return res;
  } catch (err) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

async function staleWhileRevalidate(event, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(event.request);
  const networkPromise = fetch(event.request)
    .then((res) => {
      if (res && res.ok) cache.put(event.request, res.clone());
      return res;
    })
    .catch(() => null);
  return cached || (await networkPromise) || new Response('', { status: 504 });
}

async function networkFirstNavigation(event) {
  try {
    const res = await fetch(event.request);
    // Al abrir/recargar se compara la versión del servidor con la guardada. Si cambió, se
    // descartan los archivos guardados ANTES de entregar la página, así todo lo que pida
    // después sale de la versión nueva.
    const build = res && res.ok ? res.headers.get(BUILD_HEADER) : null;
    if (build) {
      if ((await getBuild()) !== build) {
        await caches.delete(ASSETS_CACHE);
        await setBuild(build);
      }
      event.waitUntil(precacheBuild(build));
      // Copia de la página para abrir sin conexión.
      try {
        const url = new URL(event.request.url);
        const key = url.pathname.includes('app.html') ? './app.html' : (url.pathname.endsWith('/') || url.pathname.includes('index.html')) ? './index.html' : null;
        if (key) (await caches.open(SHELL_CACHE)).put(key, res.clone());
      } catch { /* noop */ }
    }
    return res;
  } catch (err) {
    const cache = await caches.open(SHELL_CACHE);
    const url = new URL(event.request.url);
    // Fallback al shell correspondiente
    if (url.pathname.includes('app.html')) {
      return (await cache.match('./app.html')) || Response.error();
    }
    return (
      (await cache.match('./index.html')) ||
      (await cache.match(event.request)) ||
      Response.error()
    );
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca cachear API/auth/webhooks — dejamos pasar para que la cola offline lo maneje.
  if (url.origin === self.location.origin && isApiRequest(url)) return;

  // Navegación HTML: network-first con fallback al shell
  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(event));
    return;
  }

  // CDNs: stale-while-revalidate
  if (isCdnRequest(url)) {
    event.respondWith(staleWhileRevalidate(event, CDN_CACHE));
    return;
  }

  // Mismo origen (JS/CSS del app): guardados por versión desplegada (ver buildAsset).
  if (url.origin === self.location.origin) {
    // La lista de archivos y el propio service worker van siempre a la red.
    if (url.pathname === '/asset-manifest.json' || url.pathname.endsWith('/sw.js')) return;
    event.respondWith(buildAsset(event));
    return;
  }
});

// Permitir que la app fuerce un refresh del SW desde la UI
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
