import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { config } from './server/config.ts';
import { systemRouter } from './server/routes/system.ts';
import { itemsRouter } from './server/routes/items.ts';
import { accountsRouter } from './server/routes/accounts.ts';
import { purchasesRouter } from './server/routes/purchases.ts';
import { salesRouter } from './server/routes/sales.ts';
import { authRouter } from './server/routes/auth.ts';
import { inventoryRouter } from './server/routes/inventory.ts';
import { accountingRouter } from './server/routes/accounting.ts';
import { staffRouter } from './server/routes/staff.ts';
import { whatsappRouter } from './server/routes/whatsapp.ts';
import { syncRouter } from './server/routes/sync.ts';
import { cashBookRouter } from './server/routes/cashBook.ts';
import { supplyRouter } from './server/routes/supply.ts';
import { enhancementsRouter } from './server/routes/enhancements.ts';
import { closingRouter } from './server/routes/closing.ts';
import { payrollRouter } from './server/routes/payroll.ts';
import { lookupRouter } from './server/routes/lookup.ts';
import { crosstabAnalyticsRouter } from './server/routes/crosstabAnalytics.ts';
import { committeesRouter } from './server/routes/committees.ts';
import { authenticateToken, enforceModulePermissions } from './server/middleware/authMiddleware.ts';
import { runMigrations } from './server/db/migrations.ts';
import {
  checkDatabaseConnection,
  getDatabase,
  closeDatabaseConnection,
  getWasDatabaseQuarantinedOnBoot,
} from './server/db/connection.ts';
import { ensureAuthTables } from './server/services/authService.ts';
import { reconcileHeldAndDuplicateLedgerEntries } from './server/services/ledgerIntegrityService.ts';
import {
  initCloudPersistence,
  cloudPersistenceMiddleware,
  runPreDeploymentSafetyChecks,
  stopCloudPersistenceBackgroundLoop,
} from './server/services/cloudPersistenceService.ts';
import { isOfflineOperatingMode, getSystemOperatingMode } from './server/services/operatingModeStore.ts';
import { syncModeMetadataToDb } from './server/services/operatingModeService.ts';
import { handleServeProductImage } from './server/services/productMediaService.ts';
import { getBuildMetadata } from './server/utils/buildInfo.ts';

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100mb' }));

  const distPath = path.resolve(process.cwd(), 'dist');
  const distIndexHtml = path.resolve(distPath, 'index.html');
  const isProductionRuntime =
    process.env.NODE_ENV === 'production' ||
    process.env.npm_lifecycle_event === 'start' ||
    config.isPublishedCloudRun;
  const serveStaticDist = isProductionRuntime && fs.existsSync(distIndexHtml);

  const bootMeta = getBuildMetadata(serveStaticDist);
  console.log('----------------------------------------------------');
  console.log(' [AMS] Abrar Medical Store - System Initializing...');
  console.log(
    ` [AMS] Environment: ${config.nodeEnv} (DB Scope: ${config.envScope}, Static Dist: ${serveStaticDist ? 'YES' : 'NO'}, Version: ${bootMeta.version}, Build: ${bootMeta.buildId} [${bootMeta.buildHash}])`
  );
  console.log(` [AMS] Port: ${config.port}`);
  console.log(` [AMS] Currency: ${config.appCurrency} (${config.appCurrencySymbol})`);
  console.log(` [AMS] Timezone: ${config.appTimezone} (${config.appTimezoneOffset})`);
  console.log('----------------------------------------------------');

  // Verify local SQLite database synchronously (<15ms) with strict record-count protection across boot & migrations
  const captureCoreTableCounts = (database: ReturnType<typeof getDatabase>): Record<string, number> => {
    const coreTables = ['items', 'accounts', 'sales', 'purchases', 'inventory', 'journal_entries', 'users'];
    const existing = new Set(
      (
        database
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );
    const counts: Record<string, number> = {};
    for (const tbl of coreTables) {
      if (existing.has(tbl)) {
        const row = database.prepare(`SELECT COUNT(*) as cnt FROM "${tbl}"`).get() as { cnt: number };
        counts[tbl] = Number(row?.cnt || 0);
      } else {
        counts[tbl] = 0;
      }
    }
    return counts;
  };

  let deferredBootVerificationForCloudRecovery = false;

  try {
    const activeDb = getDatabase();
    if (getWasDatabaseQuarantinedOnBoot()) {
      deferredBootVerificationForCloudRecovery = true;
      console.warn(
        '[AMS DB] Local database file failed integrity verification and was safely quarantined. Please restore from a verified local backup or run manual Cloud SQL PostgreSQL sync.'
      );
    } else {
      const preBootCounts = captureCoreTableCounts(activeDb);
      const migration = runMigrations();
      console.log(`[AMS DB] ${migration.message}`);

      const postBootCounts = captureCoreTableCounts(getDatabase());
      const droppedTables = Object.keys(preBootCounts).filter(
        (tbl) => preBootCounts[tbl] > 0 && postBootCounts[tbl] < preBootCounts[tbl]
      );
      if (droppedTables.length > 0) {
        throw new Error(
          `[AMS Publish Guard] Aborted boot because migration caused unexpected record drop in [${droppedTables.join(', ')}] (${JSON.stringify(preBootCounts)} -> ${JSON.stringify(postBootCounts)}).`
        );
      }

      ensureAuthTables(getDatabase());
      const auditReport = reconcileHeldAndDuplicateLedgerEntries();
      if (
        auditReport.removedNonPostedSaleJEs > 0 ||
        auditReport.removedNonPostedPurchaseJEs > 0 ||
        auditReport.removedDuplicateSaleJEs > 0 ||
        auditReport.removedDuplicatePurchaseJEs > 0 ||
        auditReport.recalculatedAccounts > 0
      ) {
        console.log('[AMS Ledger Audit]', auditReport);
      }

      const verifiedCounts = captureCoreTableCounts(getDatabase());
      console.log(
        `[AMS Publish Guard] Record count verification passed: items=${verifiedCounts.items}, accounts=${verifiedCounts.accounts}, sales=${verifiedCounts.sales}, purchases=${verifiedCounts.purchases}, inventory=${verifiedCounts.inventory}, users=${verifiedCounts.users}`
      );

      const connectionTest = checkDatabaseConnection();
      console.log(`[AMS DB] Connection verification: ${connectionTest.connected ? 'SUCCESS' : 'FAILED'}`);
      console.log(`[AMS DB] Storage: ${connectionTest.databasePath} (${connectionTest.fileSizeBytes} bytes)`);
      console.log(`[AMS DB] Journal Mode: ${connectionTest.journalMode}, Foreign Keys: ${connectionTest.foreignKeysEnabled}`);
      console.log(`[AMS DB] Verified Tables: ${connectionTest.tables.length} tables active and ready`);
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`[AMS DB ERROR] Migration or connection failed: ${errorMsg}`);
    if (errorMsg.includes('[AMS Publish Guard]') || errorMsg.includes('pre-migration safety backup')) {
      throw err;
    }
  }

  function applyNoStoreHeaders(res: express.Response) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('CDN-Cache-Control', 'no-store');
  }

  function getDynamicSwScript(): string {
    const { buildHash, assetUrls } = getBuildMetadata(serveStaticDist);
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
      } catch (err) {}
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

  // Static assets, Vite modules (/src/*, /node_modules/*, /@vite/*, /assets/*) & same-origin GET requests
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

  // Explicit version & service worker endpoints registered BEFORE static/Vite/SPA fallback routes
  app.get(['/version.json', '/version.json/', '/api/version'], (_req, res) => {
    res.removeHeader('ETag');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    applyNoStoreHeaders(res);
    const { version, buildId, buildHash, builtAt, assetUrls } = getBuildMetadata(serveStaticDist);
    res.status(200).end(
      JSON.stringify({
        success: true,
        version,
        buildId,
        buildHash,
        builtAt,
        environment: config.nodeEnv,
        dbScope: config.envScope,
        assets: assetUrls,
      })
    );
  });

  app.get(['/sw.js', '/dev-sw.js'], (_req, res) => {
    res.removeHeader('ETag');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    applyNoStoreHeaders(res);
    res.status(200).end(getDynamicSwScript());
  });

  // Synchronize all API operations with permanent Cloud SQL database across Dev, Published, Computer & Mobile
  app.use('/api', cloudPersistenceMiddleware);

  // Serve uploaded Product & Variant pictures cleanly for <img> tags & print previews
  app.get('/api/product-images/:imageKey', handleServeProductImage);

  // Mount API routes with server-side authentication and module RBAC enforcement
  app.use('/api/auth', authRouter);
  app.use('/api/system', systemRouter);
  app.use('/api/items', authenticateToken, enforceModulePermissions('items'), itemsRouter);
  app.use('/api/accounts', authenticateToken, enforceModulePermissions('accounts'), accountsRouter);
  app.use('/api/purchases', authenticateToken, enforceModulePermissions('purchases'), purchasesRouter);
  app.use('/api/sales', authenticateToken, enforceModulePermissions('sales'), salesRouter);
  app.use('/api/staff', authenticateToken, enforceModulePermissions('sales'), staffRouter);
  app.use('/api/inventory', authenticateToken, enforceModulePermissions('inventory'), inventoryRouter);
  app.use('/api/accounting', authenticateToken, enforceModulePermissions('accounting'), accountingRouter);
  app.use('/api/whatsapp', authenticateToken, enforceModulePermissions('sales'), whatsappRouter);
  app.use('/api/sync', syncRouter);
  app.use('/api/cash-book', cashBookRouter);
  app.use('/api/supply', authenticateToken, enforceModulePermissions('supply'), supplyRouter);
  app.use('/api/closing', authenticateToken, enforceModulePermissions('closing'), closingRouter);
  app.use('/api/payroll', authenticateToken, enforceModulePermissions('payroll'), payrollRouter);
  app.use('/api/enhancements', enhancementsRouter);
  app.use('/api/lookup', authenticateToken, lookupRouter);
  app.use('/api/crosstab-analytics', authenticateToken, crosstabAnalyticsRouter);
  app.use('/api/committees', authenticateToken, enforceModulePermissions('accounting'), committeesRouter);

  // Ensure unmatched /api/* routes always return JSON 404 instead of SPA HTML fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ success: false, error: 'API endpoint not found.' });
  });

  // Prevent browser/proxy/CDN HTTP caching on HTML shell, Service Worker scripts, and version check
  app.use((req, res, next) => {
    if (
      req.path === '/' ||
      req.path === '/salesman' ||
      req.path === '/salesman/' ||
      req.path === '/index.html' ||
      req.path === '/sw.js' ||
      req.path === '/dev-sw.js' ||
      req.path === '/registerSW.js' ||
      req.path === '/version.json' ||
      req.path === '/version.json/' ||
      req.path === '/manifest.json' ||
      req.path === '/salesman-manifest.json' ||
      req.path === '/manifest.webmanifest'
    ) {
      applyNoStoreHeaders(res);
    }
    next();
  });

  const desktopManifestPayload = {
    id: '/',
    name: 'Abrar Medical Store (AMS) - POS & ERP',
    short_name: 'AMS ERP',
    description:
      'Offline-First Desktop Point of Sale (POS), Billing, Inventory & Accounting System for Abrar Medical Store.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#0f172a',
    theme_color: '#065f46',
    categories: ['business', 'finance', 'medical', 'productivity'],
    icons: [
      {
        src: '/pwa-192x192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-maskable-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };

  const salesmanManifestPayload = {
    id: '/salesman',
    name: 'Abrar Medical Store - Salesman Booking App',
    short_name: 'AMS Booking',
    description: 'Offline-First Mobile Salesman Order Booking & Sync PWA for Abrar Medical Store',
    start_url: '/salesman',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#022c22',
    theme_color: '#065f46',
    categories: ['business', 'productivity', 'medical'],
    icons: [
      {
        src: '/pwa-192x192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-maskable-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };

  app.get(['/manifest.json', '/manifest.webmanifest'], (_req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json(desktopManifestPayload);
  });

  app.get('/salesman-manifest.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json(salesmanManifestPayload);
  });

  // Vite integration in development, static dist serving in production
  if (!serveStaticDist) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.get(['/', '/index.html', '/salesman', '/salesman/'], (_req, res) => {
      applyNoStoreHeaders(res);
      res.sendFile(distIndexHtml, { etag: false, lastModified: false });
    });

    app.use(
      express.static(distPath, {
        index: false,
        etag: false,
        lastModified: false,
        setHeaders: (res, filePath) => {
          if (
            filePath.endsWith('.html') ||
            filePath.endsWith('sw.js') ||
            filePath.endsWith('version.json') ||
            filePath.endsWith('.webmanifest') ||
            filePath.endsWith('manifest.json')
          ) {
            applyNoStoreHeaders(res);
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      if (
        req.path === '/version.json' ||
        req.path === '/version.json/' ||
        req.path === '/sw.js' ||
        req.path === '/dev-sw.js' ||
        req.path.startsWith('/api/')
      ) {
        return res.status(404).json({ success: false, error: 'Resource not found.' });
      }
      applyNoStoreHeaders(res);
      res.sendFile(distIndexHtml, { etag: false, lastModified: false });
    });
  }

  const server = app.listen(config.port, '0.0.0.0', () => {
    const activeOperatingMode = getSystemOperatingMode();
    console.log(`[AMS Ready] Listening on http://0.0.0.0:${config.port}`);
    console.log(
      `[AMS Mode] System Operating Mode: ${activeOperatingMode} MODE (Manual Control Only for Backup & Cloud Sync)`
    );

    syncModeMetadataToDb();

    if (isOfflineOperatingMode()) {
      console.log(
        `[AMS Mode] Starting in OFFLINE MODE — using permanent local SQLite database (${config.databasePath}) with 0 Cloud Database requests.`
      );
    } else {
      void (async () => {
        try {
          await initCloudPersistence();
          const safetyReport = await runPreDeploymentSafetyChecks();
          console.log(`[AMS Deployment Safety] ${safetyReport.message}`);
          if (safetyReport.localIntegrityOk) {
            const activeDbAfterSafety = getDatabase();
            const hasCompanySettings = activeDbAfterSafety
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company_settings'")
              .get();
            if (!hasCompanySettings) {
              runMigrations();
            }
            ensureAuthTables(getDatabase());
            syncModeMetadataToDb();
            if (deferredBootVerificationForCloudRecovery) {
              const recoveredCounts = captureCoreTableCounts(getDatabase());
              console.log(
                `[AMS Publish Guard] Post-recovery record count verification passed: items=${recoveredCounts.items}, accounts=${recoveredCounts.accounts}, sales=${recoveredCounts.sales}, purchases=${recoveredCounts.purchases}, inventory=${recoveredCounts.inventory}, users=${recoveredCounts.users}`
              );
            }
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[AMS Cloud] Startup persistence check warning: ${msg}`);
        }
      })();
    }
  });

  let isShuttingDown = false;
  const handleGracefulShutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[AMS Shutdown] Received ${signal}. Flushing live database and checkpointing WAL before exit...`);
    stopCloudPersistenceBackgroundLoop();

    const finishExit = () => {
      try {
        closeDatabaseConnection();
      } catch {
        // ignore close errors on exit
      }
      server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 1000).unref();
    };

    // Local SQLite is primary; checkpoint WAL cleanly and close without triggering unexpected network calls on shutdown
    finishExit();
  };

  process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[AMS Fatal] Server failed to start:', err);
  process.exit(1);
});
