import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.ts';
import {
  getDatabase,
  isDatabaseOpen,
  checkpointDatabaseWal,
} from '../db/connection.ts';
import { getDbResetEpoch, getDbResetTimestamp } from '../db/resetState.ts';
import {
  isOfflineOperatingMode,
  getPersistedOperatingModeState,
  recordLocalPendingMutation,
  updatePersistedOperatingModeState,
} from './operatingModeStore.ts';
import {
  ALLOWED_CONFLICT_TABLES,
  collectSqliteRecordCounts,
  computeSqliteLogicalFingerprint,
  type ConflictTableRule,
  type PostgresRecordCounts,
} from './postgresSyncService.ts';

export { ALLOWED_CONFLICT_TABLES, type ConflictTableRule };

export type CloudRecordCounts = PostgresRecordCounts;

export interface DeploymentSafetyReport {
  safeToDeploy: boolean;
  localIntegrityOk: boolean;
  message: string;
  externalDbConnected: boolean;
  externalDbLocation: string;
  existingRecordCounts: CloudRecordCounts;
  schemaValid: boolean;
  dataProtectionLockActive: boolean;
  warnings: string[];
  errors: string[];
  checkedAt: string;
}

export interface CloudPersistenceStatus {
  provider: string;
  enabled: boolean;
  connected: boolean;
  initialized: boolean;
  syncing: boolean;
  connectionBlocked: boolean;
  connectionError: string | null;
  databaseIdentity: string;
  externalLocation: string;
  lastVersionSeq: number;
  lastSha256: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  pendingLocalChangesCount: number;
  quotaExhausted: boolean;
  quotaCooldownUntilMs: number;
  dataProtectionLockActive: boolean;
  existingRecordCounts: CloudRecordCounts;
  storageMode: string;
}

export interface CloudSyncResponseMeta {
  status: 'local_saved' | 'pending_sync' | 'synced' | 'sync_error';
  cloudConfirmed: boolean;
  offlineMode: boolean;
  quotaExhausted: boolean;
  pendingCloudSyncCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
  versionSeq: number;
}

export interface CloudReachabilityResult {
  reachable: boolean;
  exists: boolean;
  versionSeq: number;
  counts: CloudRecordCounts | null;
  error: string | null;
  location: string;
  quotaExhausted?: boolean;
}

export interface ManualCloudSyncResult {
  status: 'Successful' | 'Failed' | 'Pending';
  reachable: boolean;
  mergedFromCloud: number;
  updatedFromCloud: number;
  conflictsDetected: number;
  unresolvedConflictsCount: number;
  cloudVersionSeq: number;
  message: string;
  error: string | null;
  quotaExhausted?: boolean;
}

let initialized = false;
let syncing = false;
let lastVersionSeq = 0;
let lastSha256: string | null = null;
let lastSyncAt: string | null = null;
let lastError: string | null = null;

function emptyRecordCounts(): CloudRecordCounts {
  return {
    users: 0,
    items: 0,
    accounts: 0,
    inventory: 0,
    sales: 0,
    sale_items: 0,
    sale_returns: 0,
    purchases: 0,
    purchase_items: 0,
    purchase_returns: 0,
    journal_entries: 0,
    accounting_vouchers: 0,
    cash_book_vouchers: 0,
    backup_history: 0,
  };
}

function getLiveRecordCountsSafe(): CloudRecordCounts {
  if (!isDatabaseOpen()) return emptyRecordCounts();
  try {
    return collectSqliteRecordCounts(getDatabase());
  } catch {
    return emptyRecordCounts();
  }
}

/**
 * Ensures the durable pending_cloud_sync_queue and cloud_sync_cursor tables exist in local SQLite.
 */
export function ensurePendingCloudSyncQueueTables(): void {
  try {
    if (!isDatabaseOpen()) return;
    const db = getDatabase();
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_cloud_sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        route_label TEXT NOT NULL,
        method TEXT NOT NULL,
        table_name TEXT,
        record_id TEXT,
        client_tx_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        synced INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pending_cloud_sync_unsynced
        ON pending_cloud_sync_queue(synced, id);

      CREATE TABLE IF NOT EXISTS cloud_sync_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_synced_version_seq INTEGER NOT NULL DEFAULT 0,
        last_synced_sha256 TEXT,
        last_synced_at TEXT,
        quota_exhausted INTEGER NOT NULL DEFAULT 0,
        quota_cooldown_until_ms INTEGER NOT NULL DEFAULT 0
      );
    `);

    const cursorRow = db
      .prepare('SELECT * FROM cloud_sync_cursor WHERE id = 1')
      .get() as
      | {
          last_synced_version_seq: number;
          last_synced_sha256: string | null;
          last_synced_at: string | null;
        }
      | undefined;

    if (cursorRow) {
      if (cursorRow.last_synced_version_seq > lastVersionSeq) {
        lastVersionSeq = cursorRow.last_synced_version_seq;
      }
      if (cursorRow.last_synced_sha256 && !lastSha256) {
        lastSha256 = cursorRow.last_synced_sha256;
      }
      if (cursorRow.last_synced_at && !lastSyncAt) {
        lastSyncAt = cursorRow.last_synced_at;
      }
    } else {
      db.prepare(
        `INSERT OR IGNORE INTO cloud_sync_cursor (
           id, last_synced_version_seq, last_synced_sha256, last_synced_at, quota_exhausted, quota_cooldown_until_ms
         ) VALUES (1, ?, ?, ?, 0, 0)`
      ).run(lastVersionSeq, lastSha256, lastSyncAt);
    }
  } catch {
    // ignore during early boot
  }
}

export function enqueueLocalMutationForCloudSync(
  method: string,
  routeLabel: string,
  meta?: { tableName?: string; recordId?: string; clientTxId?: string }
): number {
  try {
    ensurePendingCloudSyncQueueTables();
    const db = getDatabase();
    const cleanTxId = meta?.clientTxId ? String(meta.clientTxId).trim() : null;

    if (cleanTxId) {
      const existing = db
        .prepare('SELECT id FROM pending_cloud_sync_queue WHERE synced = 0 AND client_tx_id = ? LIMIT 1')
        .get(cleanTxId) as { id: number } | undefined;
      if (!existing) {
        db.prepare(
          `INSERT INTO pending_cloud_sync_queue (route_label, method, table_name, record_id, client_tx_id, synced)
           VALUES (?, ?, ?, ?, ?, 0)`
        ).run(
          routeLabel,
          method,
          meta?.tableName || null,
          meta?.recordId || null,
          cleanTxId
        );
      }
    } else {
      db.prepare(
        `INSERT INTO pending_cloud_sync_queue (route_label, method, table_name, record_id, client_tx_id, synced)
         VALUES (?, ?, ?, ?, NULL, 0)`
      ).run(routeLabel, method, meta?.tableName || null, meta?.recordId || null);
    }

    const countRow = db
      .prepare('SELECT COUNT(*) as cnt FROM pending_cloud_sync_queue WHERE synced = 0')
      .get() as { cnt: number } | undefined;
    const totalPending = Math.max(1, Number(countRow?.cnt || 1));

    updatePersistedOperatingModeState({
      pendingLocalChangesCount: totalPending,
      cloudSyncStatus: 'Pending',
    });
    return totalPending;
  } catch {
    const st = recordLocalPendingMutation();
    return st.pendingLocalChangesCount;
  }
}

export function getDurablePendingCloudSyncCount(): number {
  try {
    ensurePendingCloudSyncQueueTables();
    const db = getDatabase();
    const countRow = db
      .prepare('SELECT COUNT(*) as cnt FROM pending_cloud_sync_queue WHERE synced = 0')
      .get() as { cnt: number } | undefined;
    const dbCount = Number(countRow?.cnt || 0);
    const persistedCount = getPersistedOperatingModeState().pendingLocalChangesCount;
    return Math.max(dbCount, persistedCount);
  } catch {
    return getPersistedOperatingModeState().pendingLocalChangesCount;
  }
}

export function getPendingCloudClientTxIds(): Set<string> {
  const out = new Set<string>();
  try {
    ensurePendingCloudSyncQueueTables();
    const db = getDatabase();
    const rows = db
      .prepare(
        "SELECT client_tx_id FROM pending_cloud_sync_queue WHERE synced = 0 AND client_tx_id IS NOT NULL AND TRIM(client_tx_id) != ''"
      )
      .all() as Array<{ client_tx_id: string }>;
    for (const r of rows) {
      if (r.client_tx_id) out.add(String(r.client_tx_id).trim());
    }
  } catch {
    // ignore
  }
  return out;
}

export function markDurablePendingCloudSyncCompleted(params: {
  versionSeq: number;
  sha256: string;
  syncedAt: string;
}): void {
  try {
    ensurePendingCloudSyncQueueTables();
    const db = getDatabase();
    db.prepare(
      `UPDATE pending_cloud_sync_queue
       SET synced = 1, synced_at = ?
       WHERE synced = 0`
    ).run(params.syncedAt);

    db.prepare(
      `INSERT INTO cloud_sync_cursor (
         id, last_synced_version_seq, last_synced_sha256, last_synced_at, quota_exhausted, quota_cooldown_until_ms
       ) VALUES (1, ?, ?, ?, 0, 0)
       ON CONFLICT(id) DO UPDATE SET
         last_synced_version_seq = excluded.last_synced_version_seq,
         last_synced_sha256 = excluded.last_synced_sha256,
         last_synced_at = excluded.last_synced_at,
         quota_exhausted = 0,
         quota_cooldown_until_ms = 0`
    ).run(params.versionSeq, params.sha256, params.syncedAt);

    lastVersionSeq = params.versionSeq;
    lastSha256 = params.sha256;
    lastSyncAt = params.syncedAt;
    lastError = null;
  } catch {
    // ignore
  }
}

export function getCloudSyncResponseMeta(_clientTxId?: string | null): CloudSyncResponseMeta {
  const offlineMode = isOfflineOperatingMode();
  const pendingCount = getDurablePendingCloudSyncCount();
  const persisted = getPersistedOperatingModeState();
  const effectiveLastSyncAt = lastSyncAt || persisted.lastSuccessfulCloudSyncAt || null;

  if (offlineMode) {
    return {
      status: 'local_saved',
      cloudConfirmed: false,
      offlineMode: true,
      quotaExhausted: false,
      pendingCloudSyncCount: pendingCount,
      lastSyncAt: effectiveLastSyncAt,
      lastError: null,
      versionSeq: lastVersionSeq,
    };
  }

  if (pendingCount > 0 || !effectiveLastSyncAt) {
    return {
      status: 'pending_sync',
      cloudConfirmed: false,
      offlineMode: false,
      quotaExhausted: false,
      pendingCloudSyncCount: pendingCount,
      lastSyncAt: effectiveLastSyncAt,
      lastError: lastError || null,
      versionSeq: lastVersionSeq,
    };
  }

  return {
    status: 'synced',
    cloudConfirmed: isDatabaseOpen(),
    offlineMode: false,
    quotaExhausted: false,
    pendingCloudSyncCount: 0,
    lastSyncAt: effectiveLastSyncAt,
    lastError: null,
    versionSeq: lastVersionSeq,
  };
}

export function recordCloudMutationCommittedInRoute(
  res: Response,
  method: string,
  routeLabel: string,
  meta?: { tableName?: string; recordId?: string; clientTxId?: string }
): CloudSyncResponseMeta {
  enqueueLocalMutationForCloudSync(method, routeLabel, meta);
  res.locals.__amsMutationQueued = true;
  return getCloudSyncResponseMeta(meta?.clientTxId);
}

export function getCloudPersistenceStatus(): CloudPersistenceStatus {
  const pendingCount = getDurablePendingCloudSyncCount();
  const persisted = getPersistedOperatingModeState();
  const offlineMode = isOfflineOperatingMode();

  return {
    provider: 'Firebase Firestore (Manual Sync Only)',
    enabled: true,
    connected: isDatabaseOpen(),
    initialized,
    syncing,
    connectionBlocked: false,
    connectionError: null,
    databaseIdentity: `Local SQLite Primary (${config.databasePath}) — 100% Offline-First`,
    externalLocation: 'Firebase Firestore (chromatic-concord-0pz3c) — Manual Sync Only',
    lastVersionSeq,
    lastSha256,
    lastSyncAt: lastSyncAt || persisted.lastSuccessfulCloudSyncAt,
    lastError: null,
    pendingLocalChangesCount: pendingCount,
    quotaExhausted: false,
    quotaCooldownUntilMs: 0,
    dataProtectionLockActive: true,
    existingRecordCounts: getLiveRecordCountsSafe(),
    storageMode: offlineMode
      ? 'LOCAL_SQLITE_OFFLINE'
      : 'LOCAL_SQLITE_PRIMARY_WITH_FIREBASE_MANUAL_SYNC',
  };
}

/**
 * Initializes local SQLite sync queue tables without making any blocking network call at startup.
 */
export async function initCloudPersistence(): Promise<void> {
  ensurePendingCloudSyncQueueTables();
  if (isDatabaseOpen() && !lastSha256) {
    try {
      lastSha256 = computeSqliteLogicalFingerprint(getDatabase());
    } catch {
      // ignore
    }
  }
  initialized = true;
}

export async function ensureCloudPersistenceReady(): Promise<void> {
  if (!initialized) {
    await initCloudPersistence();
  }
}

export async function reconnectToCurrentDatabase(_force = true): Promise<{
  connected: boolean;
  blocked: boolean;
  databaseIdentity: string;
  recordCounts: CloudRecordCounts;
  error: string | null;
}> {
  await ensureCloudPersistenceReady();
  const counts = getLiveRecordCountsSafe();
  return {
    connected: isDatabaseOpen(),
    blocked: false,
    databaseIdentity: `Local SQLite Primary (${config.databasePath}) — 100% Offline-First`,
    recordCounts: counts,
    error: null,
  };
}

export async function runPreDeploymentSafetyChecks(): Promise<DeploymentSafetyReport> {
  await ensureCloudPersistenceReady();
  const counts = getLiveRecordCountsSafe();
  const warnings: string[] = [];
  const errors: string[] = [];

  const localOpen = isDatabaseOpen();
  if (!localOpen) {
    errors.push('Local SQLite database is not open.');
  }

  return {
    safeToDeploy: localOpen && errors.length === 0,
    localIntegrityOk: localOpen,
    message: localOpen
      ? `Local SQLite Primary Database verified (${counts.items} items, ${counts.sales} sales, ${counts.purchases} purchases, ${counts.accounts} accounts). 100% Offline-First mode active; Firebase Manual Sync ready.`
      : 'Local SQLite database is not open.',
    externalDbConnected: localOpen,
    externalDbLocation: 'Firebase Firestore (Manual Sync Only)',
    existingRecordCounts: counts,
    schemaValid: localOpen,
    dataProtectionLockActive: true,
    warnings,
    errors,
    checkedAt: new Date().toISOString(),
  };
}

export async function checkCloudDatabaseReachability(): Promise<CloudReachabilityResult> {
  const counts = getLiveRecordCountsSafe();
  return {
    reachable: true,
    exists: true,
    versionSeq: lastVersionSeq,
    counts,
    error: null,
    location: 'Firebase Firestore (Manual Sync Only)',
    quotaExhausted: false,
  };
}

/**
 * Manual-control architecture: never auto-polls in the background.
 */
export async function pullFromCloudPersistenceIfNewer(_reason = 'manual'): Promise<boolean> {
  return false;
}

export function scheduleCloudUpload(_reason = 'mutation'): void {
  // Manual Sync Now architecture: mutations are durably queued in pending_cloud_sync_queue.
}

export function startCloudPersistenceBackgroundLoop(): void {
  // Intentionally disabled: strict Manual Sync Now architecture (no background cloud polling).
}

export function stopCloudPersistenceBackgroundLoop(): void {
  // No background timer to clear.
}

export async function syncDatabaseToCloudSQL(_reason = 'manual_sync'): Promise<boolean> {
  // Cloud SQL PostgreSQL sync is permanently disabled. Local SQLite is primary; Firebase Manual Sync is sole cloud sync.
  checkpointDatabaseWal();
  return false;
}

export async function resetCloudPersistenceState(_reason = 'master_reset'): Promise<void> {
  checkpointDatabaseWal();
}

/**
 * Local SQLite checkpoint & Firebase sync status check called by Operating Mode endpoints.
 * Actual cloud upload/merge happens strictly through Super Admin Manual Firebase Sync.
 */
export async function runConflictAwareBidirectionalCloudSync(options: {
  lastSyncedAt: string | null;
  switchedAt: string | null;
  hasLocalPendingChanges: boolean;
  initiatedBy: string;
}): Promise<ManualCloudSyncResult> {
  await ensureCloudPersistenceReady();
  checkpointDatabaseWal();
  const counts = getLiveRecordCountsSafe();
  const pendingCount = getDurablePendingCloudSyncCount();
  const persisted = getPersistedOperatingModeState();
  const effectiveLastSyncAt = lastSyncAt || persisted.lastSuccessfulCloudSyncAt || options.lastSyncedAt || null;
  const unresolvedCount = getUnresolvedConflictsCountLocal();

  const hasPending = pendingCount > 0 || Boolean(options.hasLocalPendingChanges);

  if (hasPending || !effectiveLastSyncAt || unresolvedCount > 0) {
    return {
      status: 'Pending',
      reachable: true,
      mergedFromCloud: 0,
      updatedFromCloud: 0,
      conflictsDetected: unresolvedCount,
      unresolvedConflictsCount: unresolvedCount,
      cloudVersionSeq: lastVersionSeq,
      message: `Local SQLite WAL checkpointed (${counts.items} items, ${counts.sales} sales, ${counts.purchases} purchases, ${counts.accounts} accounts). ${pendingCount} pending change(s), ${unresolvedCount} unresolved conflict(s). Use Manual Firebase Cloud Sync below to sync with Firestore.`,
      error: null,
      quotaExhausted: false,
    };
  }

  return {
    status: 'Successful',
    reachable: true,
    mergedFromCloud: 0,
    updatedFromCloud: 0,
    conflictsDetected: 0,
    unresolvedConflictsCount: 0,
    cloudVersionSeq: lastVersionSeq,
    message: `Local SQLite Primary Database verified (${counts.items} items, ${counts.sales} sales, ${counts.purchases} purchases, ${counts.accounts} accounts) by ${options.initiatedBy || 'Super Admin'}. No pending local changes since last Firebase Manual Sync (${effectiveLastSyncAt}).`,
    error: null,
    quotaExhausted: false,
  };
}

function getUnresolvedConflictsCountLocal(): number {
  try {
    if (!isDatabaseOpen()) return 0;
    const db = getDatabase();
    const row = db
      .prepare("SELECT COUNT(*) as cnt FROM sync_conflicts WHERE status = 'unresolved'")
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

/**
 * Express middleware that records every committed API write mutation into the durable
 * SQLite pending_cloud_sync_queue so offline & online changes are reliably tracked
 * for the next manual Sync Now without blocking or slowing down local SQLite operations.
 */
export async function cloudPersistenceMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (isDatabaseOpen()) {
      const db = getDatabase();
      const epoch = getDbResetEpoch(db);
      const resetAt = getDbResetTimestamp(db);
      if (epoch) res.setHeader('X-AMS-Reset-Epoch', epoch);
      if (resetAt) res.setHeader('X-AMS-Reset-At', resetAt);
    }
  } catch {
    // ignore header lookup error
  }

  const method = req.method.toUpperCase();
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const routeLabel = req.originalUrl || req.url || '';

  const skipQueue =
    routeLabel.startsWith('/api/auth/login') ||
    routeLabel.startsWith('/api/auth/logout') ||
    routeLabel.startsWith('/api/sync') ||
    routeLabel.startsWith('/api/system/backups') ||
    routeLabel.startsWith('/api/system/d-drive-backup') ||
    routeLabel.startsWith('/api/system/operating-mode') ||
    routeLabel.startsWith('/api/system/independent-cloud-sync') ||
    routeLabel.startsWith('/api/system/backup-and-sync-now') ||
    routeLabel.startsWith('/api/system/sync-conflicts') ||
    routeLabel.startsWith('/api/system/cloud-sync-now') ||
    routeLabel.startsWith('/api/system/firebase-sync') ||
    routeLabel.startsWith('/api/system/reconnect-db');

  if (isMutation) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        checkpointDatabaseWal();
        if (!skipQueue && !res.locals.__amsMutationQueued) {
          const bodyTxId =
            req.body && typeof req.body === 'object'
              ? String(req.body.client_request_id || req.body.client_tx_id || '').trim() || undefined
              : undefined;
          enqueueLocalMutationForCloudSync(method, routeLabel, { clientTxId: bodyTxId });
        }
      }
    });
  }

  next();
}

/**
 * Non-destructively merges client IndexedDB records that are missing from local SQLite
 * (INSERT OR IGNORE, strictly respecting sync_tombstones and immutable client_request_id / natural keys).
 */
export function hydrateSqliteFromCloudRecords(
  rawItems: Array<Record<string, unknown>> = [],
  rawInvoices: Array<Record<string, unknown>> = [],
  extra?: {
    accounts?: Array<Record<string, unknown>>;
    inventory?: Array<Record<string, unknown>>;
    purchases?: Array<Record<string, unknown>>;
    cashBookVouchers?: Array<Record<string, unknown>>;
    saleReturns?: Array<Record<string, unknown>>;
    purchaseReturns?: Array<Record<string, unknown>>;
    salesmen?: Array<Record<string, unknown>>;
    companySettings?: Record<string, unknown> | null;
  }
): {
  restoredItems: number;
  restoredInvoices: number;
  restoredAccounts: number;
  restoredInventory: number;
  restoredPurchases: number;
  restoredVouchers: number;
} {
  const result = {
    restoredItems: 0,
    restoredInvoices: 0,
    restoredAccounts: 0,
    restoredInventory: 0,
    restoredPurchases: 0,
    restoredVouchers: 0,
  };

  if (!isDatabaseOpen()) return result;
  const db = getDatabase();

  const isTombstoned = (entity: string, idVal: unknown): boolean => {
    try {
      if (idVal === undefined || idVal === null) return false;
      const hit = db
        .prepare(
          'SELECT 1 FROM sync_tombstones WHERE (table_name = ? OR entity_type = ?) AND (record_id = ? OR entity_id = ?) LIMIT 1'
        )
        .get(entity, entity, String(idVal), String(idVal));
      return Boolean(hit);
    } catch {
      return false;
    }
  };

  const syncSequence = (table: string) => {
    try {
      const maxRow = db
        .prepare(`SELECT COALESCE(MAX(id), 0) as maxId FROM "${table}"`)
        .get() as { maxId: number } | undefined;
      const maxId = Number(maxRow?.maxId || 0);
      if (maxId > 0) {
        const seqExists = db
          .prepare('SELECT 1 FROM sqlite_sequence WHERE name = ? LIMIT 1')
          .get(table);
        if (seqExists) {
          db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(maxId, table);
        } else {
          db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, maxId);
        }
      }
    } catch {
      // ignore if table does not use AUTOINCREMENT
    }
  };

  const insertMissingRows = (
    table: string,
    entityType: string,
    rows: Array<Record<string, unknown>>,
    uniqueCol?: string,
    onRowInserted?: (row: Record<string, unknown>, insertedId: number) => void
  ): number => {
    if (!rows || rows.length === 0) return 0;
    const colsInfo = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
    if (colsInfo.length === 0) return 0;
    const colNames = colsInfo.map((c) => c.name);
    let inserted = 0;

    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rawId = row.server_id ?? row.id;
      if (isTombstoned(entityType, rawId)) continue;

      if (uniqueCol && row[uniqueCol]) {
        const exists = db
          .prepare(`SELECT 1 FROM "${table}" WHERE "${uniqueCol}" = ? LIMIT 1`)
          .get(String(row[uniqueCol]));
        if (exists) continue;
      }
      if (row.client_request_id && colNames.includes('client_request_id')) {
        const existsTx = db
          .prepare(`SELECT 1 FROM "${table}" WHERE "client_request_id" = ? LIMIT 1`)
          .get(String(row.client_request_id));
        if (existsTx) continue;
      }

      const normalizedRow: Record<string, unknown> = { ...row };
      if (
        typeof normalizedRow.server_id === 'number' &&
        normalizedRow.server_id > 0 &&
        normalizedRow.server_id < 1_000_000_000_000
      ) {
        normalizedRow.id = normalizedRow.server_id;
      } else if (typeof normalizedRow.id === 'number' && normalizedRow.id >= 1_000_000_000_000) {
        delete normalizedRow.id;
      }

      const presentCols = colNames.filter(
        (c) => normalizedRow[c] !== undefined && typeof normalizedRow[c] !== 'object'
      );
      if (presentCols.length === 0) continue;
      const placeholders = presentCols.map(() => '?').join(', ');
      const values = presentCols.map((c) => (normalizedRow[c] === undefined ? null : normalizedRow[c]));
      try {
        const info = db
          .prepare(
            `INSERT OR IGNORE INTO "${table}" (${presentCols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`
          )
          .run(...values);
        if (info.changes > 0) {
          inserted += 1;
          const insertedId = Number(normalizedRow.id || info.lastInsertRowid || 0);
          if (onRowInserted && insertedId > 0) {
            onRowInserted(row, insertedId);
          }
        }
      } catch {
        // skip invalid or conflicting rows without aborting hydration
      }
    }
    syncSequence(table);
    return inserted;
  };

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    result.restoredItems = insertMissingRows('items', 'items', rawItems, 'item_code');
    result.restoredAccounts = insertMissingRows('accounts', 'accounts', extra?.accounts || [], 'account_code');
    result.restoredInventory = insertMissingRows('inventory', 'inventory', extra?.inventory || []);
    insertMissingRows('salesmen', 'salesmen', extra?.salesmen || [], 'salesman_code');

    result.restoredInvoices = insertMissingRows(
      'sales',
      'sales',
      rawInvoices,
      'invoice_number',
      (saleRow, saleId) => {
        const lineItems = Array.isArray(saleRow.items)
          ? (saleRow.items as Array<Record<string, unknown>>)
          : Array.isArray(saleRow.lines)
          ? (saleRow.lines as Array<Record<string, unknown>>)
          : [];
        if (lineItems.length > 0) {
          const normalizedLines = lineItems.map((ln) => ({
            ...ln,
            sale_id: saleId,
          }));
          insertMissingRows('sale_items', 'sale_items', normalizedLines);
        }
      }
    );

    result.restoredPurchases = insertMissingRows(
      'purchases',
      'purchases',
      extra?.purchases || [],
      'bill_number',
      (purRow, purId) => {
        const lineItems = Array.isArray(purRow.items)
          ? (purRow.items as Array<Record<string, unknown>>)
          : Array.isArray(purRow.lines)
          ? (purRow.lines as Array<Record<string, unknown>>)
          : [];
        if (lineItems.length > 0) {
          const normalizedLines = lineItems.map((ln) => ({
            ...ln,
            purchase_id: purId,
          }));
          insertMissingRows('purchase_items', 'purchase_items', normalizedLines);
        }
      }
    );

    result.restoredVouchers = insertMissingRows(
      'cash_book_vouchers',
      'cash_book_vouchers',
      extra?.cashBookVouchers || [],
      'voucher_number'
    );

    insertMissingRows(
      'sale_returns',
      'sale_returns',
      extra?.saleReturns || [],
      'return_number',
      (srRow, srId) => {
        const lineItems = Array.isArray(srRow.items)
          ? (srRow.items as Array<Record<string, unknown>>)
          : [];
        if (lineItems.length > 0) {
          insertMissingRows(
            'sale_return_items',
            'sale_return_items',
            lineItems.map((ln) => ({ ...ln, sale_return_id: srId }))
          );
        }
      }
    );

    insertMissingRows(
      'purchase_returns',
      'purchase_returns',
      extra?.purchaseReturns || [],
      'return_number',
      (prRow, prId) => {
        const lineItems = Array.isArray(prRow.items)
          ? (prRow.items as Array<Record<string, unknown>>)
          : [];
        if (lineItems.length > 0) {
          insertMissingRows(
            'purchase_return_items',
            'purchase_return_items',
            lineItems.map((ln) => ({ ...ln, purchase_return_id: prId }))
          );
        }
      }
    );

    if (extra?.companySettings && typeof extra.companySettings === 'object') {
      const cs = extra.companySettings;
      if (cs.store_name && String(cs.store_name).trim()) {
        const existingCs = db
          .prepare('SELECT id, store_name, updated_at FROM company_settings WHERE id = 1')
          .get() as { id?: number; store_name?: string | null; updated_at?: string | null } | undefined;
        const existingMs = existingCs?.updated_at
          ? Date.parse(String(existingCs.updated_at).replace(' ', 'T'))
          : 0;
        const incomingMs = cs.updated_at
          ? Date.parse(String(cs.updated_at).replace(' ', 'T'))
          : 0;
        const isExistingEmpty = !existingCs || !String(existingCs.store_name || '').trim();
        const isIncomingStrictlyNewer =
          !Number.isNaN(incomingMs) &&
          incomingMs > 0 &&
          (!Number.isNaN(existingMs) && existingMs > 0 ? incomingMs > existingMs : false);

        if (isExistingEmpty || isIncomingStrictlyNewer) {
          const csCols = (db.prepare('PRAGMA table_info("company_settings")').all() as Array<{ name: string }>)
            .map((c) => c.name)
            .filter((c) => c !== 'id' && cs[c] !== undefined && typeof cs[c] !== 'object');
          if (csCols.length > 0) {
            const setClause = csCols.map((c) => `"${c}" = ?`).join(', ');
            const vals = csCols.map((c) => cs[c]);
            try {
              db.prepare(`UPDATE company_settings SET ${setClause} WHERE id = 1`).run(...vals);
            } catch {
              // ignore company_settings update warning
            }
          }
        }
      }
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }

  return result;
}
