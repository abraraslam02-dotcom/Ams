import type Database from 'better-sqlite3';

export function ensureResetStateTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_system_state (
      state_key TEXT PRIMARY KEY,
      state_value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

export function getDbResetEpoch(_db: Database.Database): string | null {
  return null;
}

export function getDbResetTimestamp(_db: Database.Database): string | null {
  return null;
}

export function bumpDbResetEpoch(
  db: Database.Database,
  _reason = 'manual_reset'
): { epoch: string; resetAt: string } {
  ensureResetStateTable(db);
  const nowIso = new Date().toISOString();
  const epoch = `RESET-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

  try {
    db.prepare(
      "DELETE FROM app_system_state WHERE state_key IN ('db_reset_epoch', 'db_reset_at', 'db_reset_reason')"
    ).run();
  } catch {
    // ignore cleanup error
  }

  return { epoch, resetAt: nowIso };
}
