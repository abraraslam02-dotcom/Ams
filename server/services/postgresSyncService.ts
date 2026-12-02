import crypto from 'crypto';
import type Database from 'better-sqlite3';

/**
 * Legacy Cloud SQL (PostgreSQL) Sync Module — Intentionally Disabled.
 *
 * Firebase Manual Sync is the ONLY authoritative cloud synchronization mechanism
 * for Abrar Medical Store business data. Local SQLite is the primary database.
 * This file retains only pure read-only SQLite helper utilities (record count
 * collection, logical fingerprint hashing, and conflict field definitions) with
 * zero PostgreSQL runtime connections or writes.
 */

export interface PostgresRecordCounts {
  users: number;
  items: number;
  accounts: number;
  inventory: number;
  sales: number;
  sale_items: number;
  sale_returns: number;
  purchases: number;
  purchase_items: number;
  purchase_returns: number;
  journal_entries: number;
  accounting_vouchers: number;
  cash_book_vouchers: number;
  backup_history: number;
}

export interface ConflictTableRule {
  table: string;
  labelCol: string;
  naturalKeyCol: string | null;
  clientTxCol?: string | null;
  compareCols: string[];
}

export const ALLOWED_CONFLICT_TABLES: readonly ConflictTableRule[] = [
  {
    table: 'items',
    labelCol: 'item_name',
    naturalKeyCol: 'item_code',
    compareCols: [
      'item_name',
      'generic_name',
      'company_name',
      'category',
      'packing',
      'purchase_price',
      'trade_price',
      'wholesale_price',
      'retail_price',
      'discount_percent',
      'tax_percent',
      'status',
    ],
  },
  {
    table: 'accounts',
    labelCol: 'account_name',
    naturalKeyCol: 'account_code',
    compareCols: [
      'account_name',
      'account_group',
      'phone',
      'address',
      'city',
      'opening_balance',
      'credit_limit',
      'status',
    ],
  },
  {
    table: 'sales',
    labelCol: 'invoice_number',
    naturalKeyCol: 'invoice_number',
    clientTxCol: 'client_request_id',
    compareCols: [
      'invoice_date',
      'customer_name',
      'payment_mode',
      'gross_total',
      'discount_amount',
      'tax_amount',
      'net_total',
      'paid_amount',
      'balance_amount',
      'status',
      'remarks',
    ],
  },
  {
    table: 'purchases',
    labelCol: 'bill_number',
    naturalKeyCol: 'bill_number',
    clientTxCol: 'client_request_id',
    compareCols: [
      'bill_date',
      'supplier_account_id',
      'payment_mode',
      'gross_total',
      'discount_amount',
      'tax_amount',
      'net_total',
      'paid_amount',
      'remaining_balance',
      'status',
      'remarks',
    ],
  },
  {
    table: 'inventory',
    labelCol: 'batch_number',
    naturalKeyCol: null,
    compareCols: [
      'batch_number',
      'expiry_date',
      'cost_price',
      'trade_price',
      'retail_price',
      'current_pack_qty',
      'current_loose_qty',
      'total_stock_units',
      'status',
    ],
  },
  {
    table: 'cash_book_vouchers',
    labelCol: 'voucher_number',
    naturalKeyCol: 'voucher_number',
    compareCols: [
      'voucher_date',
      'transaction_type',
      'category',
      'head_account_name',
      'receipt_amount',
      'payment_amount',
      'net_amount',
      'narration',
      'status',
    ],
  },
  {
    table: 'sale_returns',
    labelCol: 'return_number',
    naturalKeyCol: 'return_number',
    compareCols: ['return_date', 'net_return_amount', 'status', 'notes'],
  },
  {
    table: 'purchase_returns',
    labelCol: 'return_number',
    naturalKeyCol: 'return_number',
    compareCols: ['return_date', 'net_return_amount', 'status', 'notes'],
  },
  {
    table: 'accounting_vouchers',
    labelCol: 'voucher_number',
    naturalKeyCol: 'voucher_number',
    clientTxCol: 'client_request_id',
    compareCols: ['voucher_date', 'voucher_type', 'total_amount', 'narration', 'status'],
  },
  {
    table: 'expenses',
    labelCol: 'expense_title',
    naturalKeyCol: null,
    compareCols: ['expense_date', 'expense_title', 'category', 'amount', 'notes'],
  },
  {
    table: 'local_udhar_persons',
    labelCol: 'person_name',
    naturalKeyCol: 'client_tx_id',
    clientTxCol: 'client_tx_id',
    compareCols: ['person_name', 'mobile_number', 'opening_balance', 'notes'],
  },
  {
    table: 'local_udhar_transactions',
    labelCol: 'client_tx_id',
    naturalKeyCol: 'client_tx_id',
    clientTxCol: 'client_tx_id',
    compareCols: ['entry_type', 'amount', 'entry_datetime', 'notes'],
  },
];

export interface PostgresReachabilityResult {
  configured: boolean;
  reachable: boolean;
  exists: boolean;
  versionSeq: number;
  counts: PostgresRecordCounts | null;
  serverVersion: string | null;
  host: string;
  database: string;
  location: string;
  error: string | null;
}

export interface RelationalMergeSummary {
  insertedFromCloud: number;
  updatedFromCloud: number;
  keptLocalNewer: number;
  conflictsDetected: number;
  pushedTables: number;
  pushedRows: number;
  deduplicatedTxCount: number;
  versionSeq: number;
  syncedAt: string;
  sha256: string;
  conflictDetails: Array<{
    table: string;
    recordId: string;
    label: string;
    changedFields: string[];
  }>;
}

export function isCloudSqlConfigured(): boolean {
  return false;
}

export function getCloudSqlLocationLabel(): string {
  return 'disabled (Firebase Manual Sync Only)';
}

export function getCloudSqlStatusSummary(): {
  configured: boolean;
  connected: boolean;
  host: string;
  database: string;
  location: string;
  versionSeq: number;
  lastError: string | null;
} {
  return {
    configured: false,
    connected: false,
    host: '',
    database: '',
    location: 'disabled (Firebase Manual Sync Only)',
    versionSeq: 0,
    lastError: 'PostgreSQL / Cloud SQL sync is disabled. Firebase Manual Sync is the sole authoritative cloud sync engine.',
  };
}

function sanitizeIdentifier(name: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new Error(`Unsafe SQL identifier blocked: ${name}`);
  }
  return `"${name}"`;
}

export function collectSqliteRecordCounts(sqliteDb: Database.Database): PostgresRecordCounts {
  const countOf = (table: string): number => {
    try {
      const row = sqliteDb
        .prepare(`SELECT COUNT(*) as cnt FROM ${sanitizeIdentifier(table)}`)
        .get() as { cnt: number } | undefined;
      return Number(row?.cnt || 0);
    } catch {
      return 0;
    }
  };
  return {
    users: countOf('users'),
    items: countOf('items'),
    accounts: countOf('accounts'),
    inventory: countOf('inventory'),
    sales: countOf('sales'),
    sale_items: countOf('sale_items'),
    sale_returns: countOf('sale_returns'),
    purchases: countOf('purchases'),
    purchase_items: countOf('purchase_items'),
    purchase_returns: countOf('purchase_returns'),
    journal_entries: countOf('journal_entries'),
    accounting_vouchers: countOf('accounting_vouchers'),
    cash_book_vouchers: countOf('cash_book_vouchers'),
    backup_history: countOf('backup_history'),
  };
}

export function computeSqliteLogicalFingerprint(sqliteDb: Database.Database): string {
  const counts = collectSqliteRecordCounts(sqliteDb);
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(counts));
  const keyTables = ['sales', 'purchases', 'items', 'accounts', 'inventory', 'cash_book_vouchers'];
  for (const tbl of keyTables) {
    try {
      const row = sqliteDb
        .prepare(`SELECT MAX(id) as max_id, COUNT(*) as cnt FROM ${sanitizeIdentifier(tbl)}`)
        .get() as { max_id: number | null; cnt: number } | undefined;
      hash.update(`${tbl}:${row?.cnt || 0}:${row?.max_id || 0}|`);
    } catch {
      // ignore
    }
  }
  return hash.digest('hex');
}

export async function checkPostgresReachability(): Promise<PostgresReachabilityResult> {
  return {
    configured: false,
    reachable: false,
    exists: false,
    versionSeq: 0,
    counts: null,
    serverVersion: null,
    host: '',
    database: '',
    location: 'disabled (Firebase Manual Sync Only)',
    error: 'Cloud SQL PostgreSQL sync is disabled; Firebase Manual Sync is active.',
  };
}

export async function runRelationalBidirectionalSync(): Promise<RelationalMergeSummary> {
  throw new Error(
    'Cloud SQL PostgreSQL sync is disabled to prevent dual-sync conflicts. Use Manual Firebase Cloud Sync.'
  );
}
