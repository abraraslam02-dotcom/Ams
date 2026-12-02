import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

function computeBuildHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function buildOfflineFirstSwScript(assetUrls: string[], buildHash: string): string {
  const baseUrls = [
    '/',
    '/index.html',
    '/salesman',
    '/manifest.json',
    '/salesman-manifest.json',
    '/pwa-192x192.png',
    '/pwa-512x512.png',
    '/pwa-maskable-512x512.png',
    '/apple-touch-icon.png',
    '/icon.svg',
    ...assetUrls,
  ];
  const uniqueUrls = Array.from(new Set(baseUrls));

  return `// AMS Service Worker v17 (Build ${buildHash} - Offline-First App Shell with Safe Cache Migration)
const SW_VERSION = 'ams-sw-v17-${buildHash}';
const RUNTIME_CACHE = 'ams-runtime-v17-${buildHash}';
const FONT_CACHE = 'ams-fonts-v17';
const PRECACHE_URLS = ${JSON.stringify(uniqueUrls, null, 2)};

async function migrateExistingRuntimeCache(targetCache) {
  try {
    const keys = await caches.keys();
    const prevCaches = keys.filter(
      (k) => k !== RUNTIME_CACHE && k !== FONT_CACHE && k.startsWith('ams-runtime-')
    );
    for (const prevKey of prevCaches) {
      try {
        const oldCache = await caches.open(prevKey);
        const requests = await oldCache.keys();
        for (const req of requests) {
          const existing = await targetCache.match(req);
          if (!existing) {
            const res = await oldCache.match(req);
            if (res && res.status === 200) {
              await targetCache.put(req, res.clone());
            }
          }
        }
      } catch (e) {}
    }
  } catch (e) {}
}

async function matchFromAnyCache(req, pathname) {
  const cache = await caches.open(RUNTIME_CACHE);
  let matched = await cache.match(req);
  if (matched) return matched;
  if (pathname) {
    matched = await cache.match(pathname, { ignoreSearch: true });
    if (matched) return matched;
  }
  matched = await cache.match(req, { ignoreSearch: true });
  if (matched) return matched;

  const allKeys = await caches.keys();
  for (const key of allKeys) {
    if (key === RUNTIME_CACHE) continue;
    const other = await caches.open(key);
    matched = (await other.match(req)) || (pathname ? await other.match(pathname, { ignoreSearch: true }) : null) || (await other.match(req, { ignoreSearch: true }));
    if (matched) return matched;
  }
  return null;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(RUNTIME_CACHE);
      await migrateExistingRuntimeCache(cache);
      await Promise.allSettled(
        PRECACHE_URLS.map(async (url) => {
          try {
            const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
            if (
              res &&
              res.status === 200 &&
              !res.redirected &&
              !String(res.url || '').includes('__cookie_check')
            ) {
              await cache.put(url, res.clone());
            }
          } catch (e) {}
        })
      );
    } catch (e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const targetCache = await caches.open(RUNTIME_CACHE);
      await migrateExistingRuntimeCache(targetCache);
      const keys = await caches.keys();
      for (const key of keys) {
        if (key !== RUNTIME_CACHE && key !== FONT_CACHE) {
          await caches.delete(key);
        }
      }
      await self.clients.claim();
      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windowClients) {
        try {
          client.postMessage({
            type: 'AMS_SW_ACTIVATED',
            version: SW_VERSION,
            buildHash: '${buildHash}',
            deletedLegacy: false,
          });
        } catch (e) {}
      }
    } catch (err) {}
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data && event.data.type === 'WARM_URLS' && Array.isArray(event.data.urls)) {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(RUNTIME_CACHE);
        await Promise.allSettled(
          event.data.urls.map(async (u) => {
            try {
              const existing = await cache.match(u);
              if (!existing) {
                const res = await fetch(u, { credentials: 'same-origin' });
                if (res && res.status === 200 && !res.redirected) {
                  await cache.put(u, res.clone());
                }
              }
            } catch (e) {}
          })
        );
      } catch (e) {}
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  const url = new URL(req.url);

  // Cache cross-origin Google Fonts with safe offline fallback so offline startup never stalls on font requests
  if (url.origin !== self.location.origin) {
    if (url.hostname.includes('fonts.googleapis.com') || url.hostname.includes('fonts.gstatic.com')) {
      event.respondWith((async () => {
        const fontCache = await caches.open(FONT_CACHE);
        const cachedFont = await fontCache.match(req);
        if (cachedFont) return cachedFont;
        try {
          const res = await fetch(req);
          if (res && res.ok) {
            await fontCache.put(req, res.clone());
          }
          return res;
        } catch (e) {
          return new Response('/* offline font fallback */', {
            status: 200,
            headers: { 'Content-Type': 'text/css; charset=utf-8' },
          });
        }
      })());
    }
    return;
  }

  if (
    url.pathname.startsWith('/__') ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/sw.js' ||
    url.pathname === '/dev-sw.js' ||
    url.pathname === '/registerSW.js' ||
    url.pathname === '/version.json' ||
    url.pathname === '/version.json/'
  ) {
    return;
  }

  // Navigation requests (HTML app shell)
  const acceptHeader = req.headers.get('accept') || '';
  const isNav = req.mode === 'navigate' || acceptHeader.includes('text/html');
  if (isNav) {
    event.respondWith((async () => {
      try {
        const networkResponse = await fetch(req);
        if (networkResponse) {
          if (
            networkResponse.status === 200 &&
            !networkResponse.redirected &&
            !String(networkResponse.url || '').includes('__cookie_check')
          ) {
            const cache = await caches.open(RUNTIME_CACHE);
            cache.put(req, networkResponse.clone()).catch(() => {});
            cache.put('/index.html', networkResponse.clone()).catch(() => {});
            cache.put('/', networkResponse.clone()).catch(() => {});
          }
          return networkResponse;
        }
      } catch (err) {
        // Offline fallback
      }
      const cachedExact = await matchFromAnyCache(req, url.pathname);
      if (cachedExact) return cachedExact;
      if (url.pathname.startsWith('/salesman')) {
        const cachedSalesman = await matchFromAnyCache(req, '/salesman');
        if (cachedSalesman) return cachedSalesman;
      }
      const cachedIndex = await matchFromAnyCache(req, '/index.html');
      if (cachedIndex) return cachedIndex;
      const cachedRoot = await matchFromAnyCache(req, '/');
      if (cachedRoot) return cachedRoot;
      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><title>Abrar Medical Store (Offline Mode)</title></head><body style="background:#020617;color:#f8fafc;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="text-align:center;padding:24px;"><h2>Abrar Medical Store (Offline Mode)</h2><p>Please open the application once while connected to initialize the offline application cache.</p></div></body></html>',
        {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }
      );
    })());
    return;
  }

  // All static assets, Vite modules (/src/*, /node_modules/*, /@vite/*, /assets/*) & same-origin GET requests
  event.respondWith((async () => {
    const cache = await caches.open(RUNTIME_CACHE);
    const isImmutableHashedAsset = url.pathname.startsWith('/assets/');
    if (isImmutableHashedAsset) {
      const cachedImmutable = await matchFromAnyCache(req, url.pathname);
      if (cachedImmutable) return cachedImmutable;
    }

    try {
      const networkResponse = await fetch(req.url, { cache: 'no-store', credentials: 'same-origin' });
      if (
        networkResponse &&
        networkResponse.status === 200 &&
        !networkResponse.redirected &&
        !String(networkResponse.url || '').includes('__cookie_check')
      ) {
        cache.put(req, networkResponse.clone()).catch(() => {});
        if (url.search) {
          cache.put(url.pathname, networkResponse.clone()).catch(() => {});
        }
      }
      return networkResponse;
    } catch (err) {
      const cached = await matchFromAnyCache(req, url.pathname);
      if (cached) return cached;

      if (url.pathname.endsWith('.css') || acceptHeader.includes('text/css')) {
        return new Response('/* offline stylesheet */', {
          status: 200,
          headers: { 'Content-Type': 'text/css; charset=utf-8' },
        });
      }
      if (
        url.pathname.endsWith('.svg') ||
        url.pathname.endsWith('.png') ||
        url.pathname.endsWith('.ico') ||
        acceptHeader.includes('image/')
      ) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      throw err;
    }
  })());
});
`;
}

export default defineConfig(() => {
  const BUILD_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    define: {
      __AMS_BUILD_ID__: JSON.stringify(BUILD_ID),
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'ams-network-first-sw',
        enforce: 'post',
        closeBundle() {
          try {
            const outDir = path.resolve(import.meta.dirname, 'dist');
            if (fs.existsSync(outDir)) {
              const assetsDir = path.join(outDir, 'assets');
              const assetUrls: string[] = [];
              if (fs.existsSync(assetsDir)) {
                for (const file of fs.readdirSync(assetsDir).sort()) {
                  if (/\.(js|css|woff2?|ttf|svg|png)$/i.test(file)) {
                    assetUrls.push(`/assets/${file}`);
                  }
                }
              }
              const indexHtmlPath = path.join(outDir, 'index.html');
              const indexHtmlContent = fs.existsSync(indexHtmlPath)
                ? fs.readFileSync(indexHtmlPath, 'utf8')
                : '';
              const buildHash = computeBuildHash(`${assetUrls.join('|')}::${indexHtmlContent}`);
              fs.writeFileSync(
                path.join(outDir, 'sw.js'),
                buildOfflineFirstSwScript(assetUrls, buildHash),
                'utf8'
              );
              fs.writeFileSync(
                path.join(outDir, 'version.json'),
                JSON.stringify({
                  version: '2.12.0-ERP',
                  buildId: BUILD_ID,
                  buildHash,
                  builtAt: new Date().toISOString(),
                  assets: assetUrls,
                }),
                'utf8'
              );
            }
          } catch {
            // ignore
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio preview environment to prevent WebSocket connection errors.
      hmr: false,
      watch: null,
    },
  };
});

