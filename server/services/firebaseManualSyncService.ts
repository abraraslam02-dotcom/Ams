import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../config.ts';
import { getDatabase, isDatabaseOpen, checkpointDatabaseWal } from '../db/connection.ts';
import { createDatabaseBackup, type BackupRecord } from './backupService.ts';
import {
  getDurablePendingCloudSyncCount,
  markDurablePendingCloudSyncCompleted,
} from './cloudPersistenceService.ts';
import {
  getPersistedOperatingModeState,
  updatePersistedOperatingModeState,
} from './operatingModeStore.ts';
import { recalculateAccountBalance } from '../routes/accounts.ts';

/**
 * Strictly Business Transaction & Master Data Tables ONLY.
 * Ordered by relational dependency so parent tables are exported and restored before child tables.
 * Excludes all technical, session, log, cache, and system settings tables.
 */
export const BUSINESS_SYNC_TABLES: readonly string[] = [
  // 0. Store & Tax Settings
  'company_settings',
  'advance_tax_settings',
  // 1. Accounts, Parties, Customers, Suppliers & Cities
  'cities',
  'accounts',
  // 2. Items, Barcodes, Packing Levels, Companies & Inventory Batches
  'item_companies',
  'items',
  'item_variants',
  'item_variant_barcodes',
  'item_packing_levels',
  'item_purchase_units',
  'inventory',
  'trade_offers',
  'party_discounts',
  'party_discount_history',
  // 3. Salesmen, Deliverymen, Towns & Employees
  'salesmen',
  'deliverymen',
  'towns',
  'town_areas',
  'employees',
  'employee_salary_structures',
  // 4. General Ledger Journal Entries (restored before vouchers/invoices that reference journal_entry_id)
  'journal_entries',
  'journal_entry_lines',
  // 5. Purchases & Purchase Returns
  'purchases',
  'purchase_items',
  'purchase_returns',
  'purchase_return_items',
  // 6. Sales & Sales Returns
  'sales',
  'sale_items',
  'sale_returns',
  'sale_return_items',
  // 7. Cash Book, Vouchers, Gift Records & Demands
  'accounting_vouchers',
  'accounting_voucher_lines',
  'cash_book_vouchers',
  'payment_vouchers',
  'expenses',
  'gift_item_records',
  'inventory_demands',
  // 8. Stock Movements, Stock Ledger & Adjustments
  'batch_stock_movements',
  'stock_ledger',
  'stock_adjustments',
  'stock_adjustment_items',
  'stock_transfers',
  'stock_transfer_items',
  'physical_verifications',
  'physical_verification_items',
  // 9. Supply Operations, Settlements & Payroll Transactions
  'supply_bookings',
  'supply_booking_items',
  'town_supplies',
  'town_supply_items',
  'party_supplies',
  'party_supply_items',
  'supply_dispatches',
  'supply_returns',
  'supply_return_items',
  'supply_recoveries',
  'salesman_settlements',
  'salesman_settlement_expenses',
  'salesman_commission_payments',
  'payroll_records',
  'salary_payments',
  'employee_advances_loans',
  'employee_advance_loan_recoveries',
  'employee_financial_ledger',
  // 10. Local Udhar Register (Occasional Local Credit Persons & Transactions)
  'local_udhar_persons',
  'local_udhar_transactions',
  // 11. Deletion Tombstones (prevents deleted business transactions from reappearing)
  'sync_tombstones',
] as const;

/**
 * Natural unique keys per table used for strict duplicate prevention during manual restore/merge.
 * Note: record_uuid and client_request_id / client_tx_id are always checked BEFORE natural keys,
 * and raw numeric `id` is NEVER used alone to match disparate records across devices.
 */
const TABLE_NATURAL_UNIQUE_COLUMNS: Record<string, string[]> = {
  cities: ['name'],
  item_companies: ['name'],
  item_variant_barcodes: ['barcode'],
  accounts: ['account_code'],
  items: ['item_code'],
  sales: ['client_request_id', 'invoice_number'],
  sale_returns: ['client_tx_id', 'client_request_id', 'return_number'],
  purchases: ['client_request_id', 'bill_number'],
  purchase_returns: ['client_tx_id', 'client_request_id', 'return_number'],
  journal_entries: ['entry_number'],
  cash_book_vouchers: ['client_tx_id', 'client_request_id', 'voucher_number'],
  accounting_vouchers: ['client_request_id', 'voucher_number'],
  payment_vouchers: ['voucher_number'],
  stock_adjustments: ['adjustment_number'],
  stock_transfers: ['transfer_number'],
  physical_verifications: ['verification_number'],
  supply_bookings: ['booking_number'],
  town_supplies: ['supply_number'],
  party_supplies: ['supply_number'],
  supply_returns: ['return_number'],
  supply_recoveries: ['recovery_number'],
  salesman_settlements: ['settlement_number'],
  employees: ['employee_code'],
  salesmen: ['salesman_code'],
  inventory_demands: ['client_tx_id', 'demand_number'],
  local_udhar_persons: ['client_tx_id'],
  local_udhar_transactions: ['client_tx_id'],
};

/**
 * Foreign-key column mappings per table so that whenever a cloud record is assigned a new
 * local auto-increment ID (to avoid numeric ID collision), ALL child references remap accurately.
 */
const TABLE_FOREIGN_KEY_MAP: Record<string, Record<string, string>> = {
  employees: { linked_account_id: 'accounts' },
  item_variants: { parent_item_id: 'items' },
  item_variant_barcodes: { item_id: 'items', variant_id: 'item_variants' },
  item_packing_levels: { item_id: 'items', variant_id: 'item_variants' },
  item_purchase_units: { item_id: 'items', variant_id: 'item_variants' },
  inventory: {
    item_id: 'items',
    variant_id: 'item_variants',
    last_supplier_id: 'accounts',
  },
  trade_offers: {
    item_id: 'items',
    bonus_item_id: 'items',
    variant_id: 'item_variants',
    town_id: 'towns',
    party_account_id: 'accounts',
    supplier_account_id: 'accounts',
    salesman_id: 'salesmen',
  },
  party_discounts: {
    party_account_id: 'accounts',
    item_id: 'items',
    variant_id: 'item_variants',
  },
  party_discount_history: { party_discount_id: 'party_discounts' },
  town_areas: { town_id: 'towns' },
  employee_salary_structures: { employee_id: 'employees' },
  journal_entry_lines: { journal_entry_id: 'journal_entries', account_id: 'accounts' },
  purchases: {
    supplier_account_id: 'accounts',
    payment_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    payment_journal_entry_id: 'journal_entries',
  },
  purchase_items: {
    purchase_id: 'purchases',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  purchase_returns: {
    original_purchase_id: 'purchases',
    supplier_account_id: 'accounts',
    settlement_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
  },
  purchase_return_items: {
    purchase_return_id: 'purchase_returns',
    original_purchase_item_id: 'purchase_items',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  sales: {
    customer_account_id: 'accounts',
    payment_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    payment_journal_entry_id: 'journal_entries',
    salesman_id: 'salesmen',
    deliveryman_id: 'deliverymen',
  },
  sale_items: {
    sale_id: 'sales',
    item_id: 'items',
    inventory_id: 'inventory',
    offer_id: 'trade_offers',
    party_discount_id: 'party_discounts',
    variant_id: 'item_variants',
  },
  sale_returns: {
    original_sale_id: 'sales',
    customer_account_id: 'accounts',
    refund_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
  },
  sale_return_items: {
    sale_return_id: 'sale_returns',
    original_sale_item_id: 'sale_items',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  accounting_vouchers: {
    journal_entry_id: 'journal_entries',
  },
  accounting_voucher_lines: {
    voucher_id: 'accounting_vouchers',
    account_id: 'accounts',
  },
  cash_book_vouchers: {
    head_account_id: 'accounts',
    cash_bank_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    accounting_voucher_id: 'accounting_vouchers',
  },
  payment_vouchers: {
    party_account_id: 'accounts',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
  },
  gift_item_records: {
    purchase_id: 'purchases',
    sale_id: 'sales',
    supplier_account_id: 'accounts',
    offer_id: 'trade_offers',
    main_item_id: 'items',
    gift_item_id: 'items',
    inventory_batch_id: 'inventory',
  },
  inventory_demands: {
    supplier_account_id: 'accounts',
  },
  batch_stock_movements: {
    item_id: 'items',
    inventory_id: 'inventory',
    party_account_id: 'accounts',
    salesman_id: 'salesmen',
    variant_id: 'item_variants',
  },
  stock_adjustments: {
    journal_entry_id: 'journal_entries',
  },
  stock_adjustment_items: {
    adjustment_id: 'stock_adjustments',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  stock_transfer_items: {
    transfer_id: 'stock_transfers',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  physical_verifications: {
    adjustment_id: 'stock_adjustments',
  },
  physical_verification_items: {
    verification_id: 'physical_verifications',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  supply_bookings: {
    salesman_id: 'salesmen',
    town_id: 'towns',
    area_id: 'town_areas',
    party_account_id: 'accounts',
  },
  supply_booking_items: {
    booking_id: 'supply_bookings',
    item_id: 'items',
    offer_id: 'trade_offers',
    party_discount_id: 'party_discounts',
    variant_id: 'item_variants',
  },
  town_supplies: {
    salesman_id: 'salesmen',
    town_id: 'towns',
    area_id: 'town_areas',
  },
  town_supply_items: {
    town_supply_id: 'town_supplies',
    booking_id: 'supply_bookings',
    booking_item_id: 'supply_booking_items',
    party_account_id: 'accounts',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  party_supplies: {
    town_supply_id: 'town_supplies',
    salesman_id: 'salesmen',
    town_id: 'towns',
    area_id: 'town_areas',
    party_account_id: 'accounts',
    final_sale_id: 'sales',
  },
  party_supply_items: {
    party_supply_id: 'party_supplies',
    town_supply_id: 'town_supplies',
    party_account_id: 'accounts',
    booking_id: 'supply_bookings',
    booking_item_id: 'supply_booking_items',
    item_id: 'items',
    inventory_id: 'inventory',
    offer_id: 'trade_offers',
    party_discount_id: 'party_discounts',
    variant_id: 'item_variants',
  },
  supply_dispatches: {
    town_supply_id: 'town_supplies',
    salesman_id: 'salesmen',
    town_id: 'towns',
  },
  supply_returns: {
    town_supply_id: 'town_supplies',
    party_supply_id: 'party_supplies',
    salesman_id: 'salesmen',
    town_id: 'towns',
    party_account_id: 'accounts',
  },
  supply_return_items: {
    supply_return_id: 'supply_returns',
    town_supply_id: 'town_supplies',
    party_supply_id: 'party_supplies',
    party_supply_item_id: 'party_supply_items',
    party_account_id: 'accounts',
    item_id: 'items',
    inventory_id: 'inventory',
    variant_id: 'item_variants',
  },
  supply_recoveries: {
    salesman_id: 'salesmen',
    town_id: 'towns',
    area_id: 'town_areas',
    party_account_id: 'accounts',
    town_supply_id: 'town_supplies',
    party_supply_id: 'party_supplies',
    sale_id: 'sales',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    payment_voucher_id: 'payment_vouchers',
    cash_book_voucher_id: 'cash_book_vouchers',
    settlement_id: 'salesman_settlements',
    payment_account_id: 'accounts',
  },
  salesman_settlements: {
    salesman_id: 'salesmen',
    town_id: 'towns',
    town_supply_id: 'town_supplies',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    cash_book_voucher_id: 'cash_book_vouchers',
  },
  salesman_settlement_expenses: { settlement_id: 'salesman_settlements' },
  salesman_commission_payments: { salesman_id: 'salesmen' },
  payroll_records: { employee_id: 'employees', journal_entry_id: 'journal_entries' },
  salary_payments: {
    payroll_id: 'payroll_records',
    employee_id: 'employees',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    cash_book_voucher_id: 'cash_book_vouchers',
  },
  employee_advances_loans: {
    employee_id: 'employees',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
    cash_book_voucher_id: 'cash_book_vouchers',
  },
  employee_advance_loan_recoveries: {
    advance_loan_id: 'employee_advances_loans',
    employee_id: 'employees',
    payroll_id: 'payroll_records',
    financial_account_id: 'accounts',
    journal_entry_id: 'journal_entries',
  },
  employee_financial_ledger: {
    employee_id: 'employees',
    journal_entry_id: 'journal_entries',
  },
  local_udhar_transactions: {
    person_id: 'local_udhar_persons',
    cash_bank_account_id: 'accounts',
    cash_book_voucher_id: 'cash_book_vouchers',
  },
};

// Forward / cyclic FKs patched cleanly in Pass 2 once all tables have been inserted/mapped
const DEFERRED_FORWARD_FK_PATCHES: Array<{
  table: string;
  col: string;
  targetTable: string;
}> = [
  { table: 'inventory', col: 'last_purchase_id', targetTable: 'purchases' },
  { table: 'inventory', col: 'gift_source_purchase_id', targetTable: 'purchases' },
  { table: 'inventory', col: 'gift_record_id', targetTable: 'gift_item_records' },
  { table: 'sales', col: 'town_supply_id', targetTable: 'town_supplies' },
  { table: 'sales', col: 'party_supply_id', targetTable: 'party_supplies' },
  { table: 'accounting_vouchers', col: 'reversal_voucher_id', targetTable: 'accounting_vouchers' },
  { table: 'accounting_vouchers', col: 'reversed_from_voucher_id', targetTable: 'accounting_vouchers' },
  { table: 'supply_bookings', col: 'converted_booking_id', targetTable: 'supply_bookings' },
  { table: 'town_supplies', col: 'dispatch_id', targetTable: 'supply_dispatches' },
];

type SyncIdMap = Map<string, Map<number, number>>;

// =========================================================================
// SINGLE-FLIGHT SERVER SYNC MUTEX LOCK
// =========================================================================
export interface ServerSyncLockInfo {
  lockId: string;
  operation: string;
  owner: string;
  acquiredAt: string;
  expiresAtMs: number;
}

const SYNC_LOCK_TTL_MS = 10 * 60 * 1000;
let activeSyncLock: ServerSyncLockInfo | null = null;

export function getFirebaseSyncLockState(): {
  locked: boolean;
  lock: ServerSyncLockInfo | null;
} {
  if (activeSyncLock && Date.now() > activeSyncLock.expiresAtMs) {
    activeSyncLock = null;
  }
  return {
    locked: Boolean(activeSyncLock),
    lock: activeSyncLock ? { ...activeSyncLock } : null,
  };
}

export function acquireFirebaseSyncLock(params: {
  operation: string;
  owner?: string;
  lockId?: string;
}): ServerSyncLockInfo {
  if (activeSyncLock && Date.now() <= activeSyncLock.expiresAtMs) {
    throw new Error(
      `Another Firebase sync operation ("${activeSyncLock.operation}" started by ${activeSyncLock.owner} at ${activeSyncLock.acquiredAt}) is currently in progress. Wait for it to finish before starting a new sync.`
    );
  }
  const lock: ServerSyncLockInfo = {
    lockId: params.lockId || `lock_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    operation: params.operation,
    owner: params.owner || 'Super Admin',
    acquiredAt: new Date().toISOString(),
    expiresAtMs: Date.now() + SYNC_LOCK_TTL_MS,
  };
  activeSyncLock = lock;
  return { ...lock };
}

export function releaseFirebaseSyncLock(lockId?: string): boolean {
  if (!activeSyncLock) return true;
  if (!lockId || activeSyncLock.lockId === lockId) {
    activeSyncLock = null;
    return true;
  }
  return false;
}

export interface FirebaseSyncBatchPayload {
  batchId: string;
  syncSessionId: string;
  tableName: string;
  batchIndex: number;
  totalBatches: number;
  recordCount: number;
  recordsPayload: string;
  checksum: string;
}

export interface BusinessDataSummary {
  salesCount: number;
  saleItemsCount: number;
  saleReturnsCount: number;
  purchasesCount: number;
  purchaseItemsCount: number;
  purchaseReturnsCount: number;
  accountsCount: number;
  customersCount: number;
  suppliersCount: number;
  cashBankAccountsCount: number;
  itemsCount: number;
  inventoryBatchesCount: number;
  totalStockQuantity: number;
  journalEntriesCount: number;
  journalLinesCount: number;
  totalJournalDebit: number;
  totalJournalCredit: number;
  ledgerBalanced: boolean;
  cashBookVouchersCount: number;
  accountingVouchersCount: number;
  paymentVouchersCount: number;
  expensesCount: number;
  stockMovementsCount: number;
  totalBusinessRecords: number;
  tableCounts: Record<string, number>;
}

export interface FirebaseSyncErrorEntry {
  id: string;
  timestamp: string;
  operation: 'upload' | 'restore' | 'two_way_sync' | 'connection';
  message: string;
  details?: string;
}

export interface FirebaseSyncHistoryEntry {
  id: string;
  timestamp: string;
  operation: 'upload' | 'restore' | 'two_way_sync';
  status: 'Successful' | 'Failed';
  recordCount: number;
  batchCount: number;
  uploadedCount?: number;
  downloadedCount?: number;
  updatedCount?: number;
  deletedCount?: number;
  conflictCount?: number;
  failedCount?: number;
  operator: string;
  message: string;
}

export interface PersistedFirebaseSyncState {
  syncStatus: 'Successful' | 'Pending' | 'Failed' | 'Not Run';
  lastSuccessfulSyncAt: string | null;
  lastSyncDirection: 'upload' | 'restore' | 'two_way_sync' | null;
  lastSyncRecordCount: number;
  lastSyncBatchCount: number;
  lastUploadedCount: number;
  lastDownloadedCount: number;
  lastUpdatedCount: number;
  lastDeletedCount: number;
  lastConflictCount: number;
  lastFailedCount: number;
  lastSyncSessionId: string | null;
  lastSyncSha256: string | null;
  lastSyncOperator: string | null;
  lastSyncError: string | null;
  syncErrors: FirebaseSyncErrorEntry[];
  syncHistory: FirebaseSyncHistoryEntry[];
}

const DEFAULT_FIREBASE_SYNC_STATE: PersistedFirebaseSyncState = {
  syncStatus: 'Not Run',
  lastSuccessfulSyncAt: null,
  lastSyncDirection: null,
  lastSyncRecordCount: 0,
  lastSyncBatchCount: 0,
  lastUploadedCount: 0,
  lastDownloadedCount: 0,
  lastUpdatedCount: 0,
  lastDeletedCount: 0,
  lastConflictCount: 0,
  lastFailedCount: 0,
  lastSyncSessionId: null,
  lastSyncSha256: null,
  lastSyncOperator: null,
  lastSyncError: null,
  syncErrors: [],
  syncHistory: [],
};

function getFirebaseSyncStateFilePath(): string {
  const dir = path.dirname(config.operatingModeConfigPath);
  return path.join(dir, 'ams_firebase_manual_sync.json');
}

export function getPersistedFirebaseSyncState(): PersistedFirebaseSyncState {
  try {
    const filePath = getFirebaseSyncStateFilePath();
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedFirebaseSyncState>;
      return {
        ...DEFAULT_FIREBASE_SYNC_STATE,
        ...parsed,
        syncErrors: Array.isArray(parsed.syncErrors) ? parsed.syncErrors.slice(0, 50) : [],
        syncHistory: Array.isArray(parsed.syncHistory) ? parsed.syncHistory.slice(0, 50) : [],
      };
    }
  } catch {
    // ignore read error and fall back to default
  }
  return { ...DEFAULT_FIREBASE_SYNC_STATE };
}

export function updatePersistedFirebaseSyncState(
  patch: Partial<PersistedFirebaseSyncState>
): PersistedFirebaseSyncState {
  const current = getPersistedFirebaseSyncState();
  const next: PersistedFirebaseSyncState = {
    ...current,
    ...patch,
    syncErrors: Array.isArray(patch.syncErrors)
      ? patch.syncErrors.slice(0, 50)
      : current.syncErrors,
    syncHistory: Array.isArray(patch.syncHistory)
      ? patch.syncHistory.slice(0, 50)
      : current.syncHistory,
  };
  try {
    const filePath = getFirebaseSyncStateFilePath();
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn('[AMS Firebase Manual Sync] Failed to persist state file:', err);
  }
  return next;
}

export function recordFirebaseSyncResult(params: {
  operation: 'upload' | 'restore' | 'two_way_sync';
  status: 'Successful' | 'Failed';
  recordCount?: number;
  batchCount?: number;
  uploadedCount?: number;
  downloadedCount?: number;
  updatedCount?: number;
  deletedCount?: number;
  conflictCount?: number;
  failedCount?: number;
  syncSessionId?: string;
  sha256?: string;
  operator?: string;
  message: string;
  errorDetails?: string;
}): PersistedFirebaseSyncState {
  const nowIso = new Date().toISOString();
  const current = getPersistedFirebaseSyncState();
  const operator = params.operator || 'Super Admin';
  const recordCount = Number(params.recordCount || 0);
  const batchCount = Number(params.batchCount || 0);
  const uploadedCount = Number(params.uploadedCount ?? (params.operation === 'upload' ? recordCount : 0));
  const downloadedCount = Number(params.downloadedCount ?? (params.operation === 'restore' ? recordCount : 0));
  const updatedCount = Number(params.updatedCount || 0);
  const deletedCount = Number(params.deletedCount || 0);
  const conflictCount = Number(params.conflictCount || 0);
  const failedCount = Number(params.failedCount || (params.status === 'Failed' ? 1 : 0));

  const historyEntry: FirebaseSyncHistoryEntry = {
    id: `sync_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: nowIso,
    operation: params.operation,
    status: params.status,
    recordCount,
    batchCount,
    uploadedCount,
    downloadedCount,
    updatedCount,
    deletedCount,
    conflictCount,
    failedCount,
    operator,
    message: params.message,
  };

  const nextHistory = [historyEntry, ...current.syncHistory].slice(0, 50);

  if (params.status === 'Successful') {
    const sha256 = params.sha256 || current.lastSyncSha256 || 'firebase_manual_sync';
    // Only clear pending local changes queue when local changes were uploaded to Firebase
    if (params.operation === 'upload' || params.operation === 'two_way_sync') {
      markDurablePendingCloudSyncCompleted({
        versionSeq: current.syncHistory.length + 1,
        sha256,
        syncedAt: nowIso,
      });
    }
    const remainingPendingCount =
      params.operation === 'upload' || params.operation === 'two_way_sync'
        ? 0
        : getDurablePendingCloudSyncCount();
    updatePersistedOperatingModeState({
      cloudSyncStatus: remainingPendingCount > 0 ? 'Pending' : 'Successful',
      lastSuccessfulCloudSyncAt: nowIso,
      lastCloudSyncError: null,
      pendingLocalChangesCount: remainingPendingCount,
    });

    return updatePersistedFirebaseSyncState({
      syncStatus: remainingPendingCount > 0 ? 'Pending' : 'Successful',
      lastSuccessfulSyncAt: nowIso,
      lastSyncDirection: params.operation,
      lastSyncRecordCount: recordCount,
      lastSyncBatchCount: batchCount,
      lastUploadedCount: uploadedCount,
      lastDownloadedCount: downloadedCount,
      lastUpdatedCount: updatedCount,
      lastDeletedCount: deletedCount,
      lastConflictCount: conflictCount,
      lastFailedCount: failedCount,
      lastSyncSessionId: params.syncSessionId || current.lastSyncSessionId,
      lastSyncSha256: sha256,
      lastSyncOperator: operator,
      lastSyncError: null,
      syncHistory: nextHistory,
    });
  } else {
    const errorEntry: FirebaseSyncErrorEntry = {
      id: `err_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: nowIso,
      operation: params.operation,
      message: params.message,
      details: params.errorDetails,
    };
    const nextErrors = [errorEntry, ...current.syncErrors].slice(0, 50);

    updatePersistedOperatingModeState({
      cloudSyncStatus: 'Failed',
      lastCloudSyncError: params.message,
    });

    return updatePersistedFirebaseSyncState({
      syncStatus: 'Failed',
      lastSyncError: params.message,
      lastFailedCount: failedCount,
      syncErrors: nextErrors,
      syncHistory: nextHistory,
    });
  }
}

export function clearFirebaseSyncErrors(): PersistedFirebaseSyncState {
  updatePersistedOperatingModeState({
    lastCloudSyncError: null,
  });
  return updatePersistedFirebaseSyncState({
    lastSyncError: null,
    syncErrors: [],
  });
}

function tableExists(db: ReturnType<typeof getDatabase>, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

function safeCount(db: ReturnType<typeof getDatabase>, sql: string): number {
  try {
    const row = db.prepare(sql).get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

/**
 * Guarantees every row across all business tables has a permanent `record_uuid`
 * (reusing existing `client_request_id` or `client_tx_id` when valid & unique)
 * before export, comparison, or merge. Never alters existing `record_uuid`s.
 */
export function ensureMissingRecordUuids(db: ReturnType<typeof getDatabase>): number {
  let filledCount = 0;
  for (const tableName of BUSINESS_SYNC_TABLES) {
    if (tableName === 'sync_tombstones') continue;
    if (!tableExists(db, tableName)) continue;

    const cols = db
      .prepare(`PRAGMA table_info("${tableName}")`)
      .all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    if (!colSet.has('record_uuid')) continue;

    const missing = db
      .prepare(
        `SELECT rowid as _rowid, * FROM "${tableName}" WHERE record_uuid IS NULL OR TRIM(record_uuid) = ''`
      )
      .all() as Array<Record<string, unknown>>;
    if (missing.length === 0) continue;

    const used = new Set<string>(
      (
        db
          .prepare(
            `SELECT record_uuid FROM "${tableName}" WHERE record_uuid IS NOT NULL AND TRIM(record_uuid) != ''`
          )
          .all() as Array<{ record_uuid: string }>
      ).map((r) => String(r.record_uuid).trim())
    );

    const upd = db.prepare(`UPDATE "${tableName}" SET record_uuid = ? WHERE rowid = ?`);
    for (const row of missing) {
      let candidate = '';
      for (const txCol of ['client_request_id', 'client_tx_id']) {
        if (colSet.has(txCol) && row[txCol]) {
          const val = String(row[txCol]).trim();
          if (val && !used.has(val)) {
            candidate = val;
            break;
          }
        }
      }
      if (!candidate) {
        candidate = crypto.randomUUID();
        while (used.has(candidate)) {
          candidate = crypto.randomUUID();
        }
      }
      used.add(candidate);
      upd.run(candidate, row._rowid);
      filledCount += 1;
    }
  }
  return filledCount;
}

/**
 * Computes a complete live summary of all business transactions and ledger integrity in Local SQLite.
 */
export function getLocalBusinessDataSummary(): BusinessDataSummary {
  const empty: BusinessDataSummary = {
    salesCount: 0,
    saleItemsCount: 0,
    saleReturnsCount: 0,
    purchasesCount: 0,
    purchaseItemsCount: 0,
    purchaseReturnsCount: 0,
    accountsCount: 0,
    customersCount: 0,
    suppliersCount: 0,
    cashBankAccountsCount: 0,
    itemsCount: 0,
    inventoryBatchesCount: 0,
    totalStockQuantity: 0,
    journalEntriesCount: 0,
    journalLinesCount: 0,
    totalJournalDebit: 0,
    totalJournalCredit: 0,
    ledgerBalanced: true,
    cashBookVouchersCount: 0,
    accountingVouchersCount: 0,
    paymentVouchersCount: 0,
    expensesCount: 0,
    stockMovementsCount: 0,
    totalBusinessRecords: 0,
    tableCounts: {},
  };

  if (!isDatabaseOpen()) return empty;
  const db = getDatabase();

  const tableCounts: Record<string, number> = {};
  let totalBusinessRecords = 0;

  for (const table of BUSINESS_SYNC_TABLES) {
    if (!tableExists(db, table)) {
      tableCounts[table] = 0;
      continue;
    }
    const cnt = safeCount(db, `SELECT COUNT(*) as cnt FROM "${table}"`);
    tableCounts[table] = cnt;
    if (table !== 'sync_tombstones') {
      totalBusinessRecords += cnt;
    }
  }

  const customersCount = safeCount(
    db,
    "SELECT COUNT(*) as cnt FROM accounts WHERE LOWER(account_type) IN ('customer', 'party')"
  );
  const suppliersCount = safeCount(
    db,
    "SELECT COUNT(*) as cnt FROM accounts WHERE LOWER(account_type) IN ('supplier', 'vendor', 'company')"
  );
  const cashBankAccountsCount = safeCount(
    db,
    "SELECT COUNT(*) as cnt FROM accounts WHERE LOWER(account_type) IN ('cash', 'bank')"
  );
  const totalStockQuantity = safeCount(
    db,
    'SELECT COALESCE(SUM(total_stock_units), 0) as cnt FROM inventory'
  );

  let totalJournalDebit = 0;
  let totalJournalCredit = 0;
  try {
    const jeSums = db
      .prepare(
        `SELECT
           ROUND(COALESCE(SUM(jel.debit_amount), 0), 2) as totalDebit,
           ROUND(COALESCE(SUM(jel.credit_amount), 0), 2) as totalCredit
         FROM journal_entry_lines jel
         INNER JOIN journal_entries je ON je.id = jel.journal_entry_id
         WHERE LOWER(COALESCE(je.status, 'posted')) != 'cancelled'`
      )
      .get() as { totalDebit: number; totalCredit: number } | undefined;
    totalJournalDebit = Number(jeSums?.totalDebit || 0);
    totalJournalCredit = Number(jeSums?.totalCredit || 0);
  } catch {
    // ignore
  }

  const ledgerBalanced = Math.abs(totalJournalDebit - totalJournalCredit) <= 0.05;

  return {
    salesCount: tableCounts.sales || 0,
    saleItemsCount: tableCounts.sale_items || 0,
    saleReturnsCount: tableCounts.sale_returns || 0,
    purchasesCount: tableCounts.purchases || 0,
    purchaseItemsCount: tableCounts.purchase_items || 0,
    purchaseReturnsCount: tableCounts.purchase_returns || 0,
    accountsCount: tableCounts.accounts || 0,
    customersCount,
    suppliersCount,
    cashBankAccountsCount,
    itemsCount: tableCounts.items || 0,
    inventoryBatchesCount: tableCounts.inventory || 0,
    totalStockQuantity,
    journalEntriesCount: tableCounts.journal_entries || 0,
    journalLinesCount: tableCounts.journal_entry_lines || 0,
    totalJournalDebit,
    totalJournalCredit,
    ledgerBalanced,
    cashBookVouchersCount: tableCounts.cash_book_vouchers || 0,
    accountingVouchersCount: tableCounts.accounting_vouchers || 0,
    paymentVouchersCount: tableCounts.payment_vouchers || 0,
    expensesCount: tableCounts.expenses || 0,
    stockMovementsCount:
      (tableCounts.batch_stock_movements || 0) + (tableCounts.stock_ledger || 0),
    totalBusinessRecords,
    tableCounts,
  };
}

/**
 * Returns full Manual Firebase Sync status combined with live Local SQLite health.
 */
export function getFirebaseManualSyncStatus() {
  const syncState = getPersistedFirebaseSyncState();
  const opState = getPersistedOperatingModeState();
  const pendingCount = getDurablePendingCloudSyncCount();
  const summary = getLocalBusinessDataSummary();
  const lockState = getFirebaseSyncLockState();

  const effectiveStatus =
    lockState.locked
      ? 'Syncing'
      : syncState.syncStatus === 'Failed'
      ? 'Failed'
      : pendingCount > 0
      ? 'Pending'
      : syncState.lastSuccessfulSyncAt || opState.lastSuccessfulCloudSyncAt
      ? 'Successful'
      : 'Not Run';

  return {
    primaryDatabase: 'Local SQLite (better-sqlite3) — 100% Offline-First',
    databasePath: config.databasePath,
    dDriveDatabasePath: 'D:\\AbrarMedicalStore\\Database\\ams_medical.db',
    localDatabaseConnected: isDatabaseOpen(),
    cloudDestination: 'Firebase Firestore (Sole Authoritative Cloud Sync — Manual Only)',
    autoSyncEnabled: false,
    backgroundListenersEnabled: false,
    syncStatus: effectiveStatus,
    syncLocked: lockState.locked,
    activeLock: lockState.lock,
    lastSuccessfulSyncAt:
      syncState.lastSuccessfulSyncAt || opState.lastSuccessfulCloudSyncAt || null,
    lastSyncDirection: syncState.lastSyncDirection,
    lastSyncRecordCount: syncState.lastSyncRecordCount,
    lastSyncBatchCount: syncState.lastSyncBatchCount,
    lastUploadedCount: syncState.lastUploadedCount || 0,
    lastDownloadedCount: syncState.lastDownloadedCount || 0,
    lastUpdatedCount: syncState.lastUpdatedCount || 0,
    lastDeletedCount: syncState.lastDeletedCount || 0,
    lastConflictCount: syncState.lastConflictCount || 0,
    lastFailedCount: syncState.lastFailedCount || 0,
    lastSyncSessionId: syncState.lastSyncSessionId,
    lastSyncSha256: syncState.lastSyncSha256,
    lastSyncOperator: syncState.lastSyncOperator,
    lastSyncError: syncState.lastSyncError,
    pendingLocalChangesCount: pendingCount,
    syncErrors: syncState.syncErrors,
    syncHistory: syncState.syncHistory,
    businessDataSummary: summary,
  };
}

/**
 * Exports all actual business transactions and tombstones from Local SQLite into deterministic,
 * UUID-guaranteed, checksum-verified batches ready for manual upload to Firebase Firestore.
 */
export function exportBusinessTransactionsForFirebase(): {
  syncSessionId: string;
  exportedAt: string;
  totalRecords: number;
  totalBatches: number;
  overallSha256: string;
  summary: BusinessDataSummary;
  batches: FirebaseSyncBatchPayload[];
} {
  if (!isDatabaseOpen()) {
    throw new Error('Local SQLite database is not open.');
  }
  checkpointDatabaseWal();
  const db = getDatabase();
  ensureMissingRecordUuids(db);

  const exportedAt = new Date().toISOString();
  const syncSessionId = `sync_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const summary = getLocalBusinessDataSummary();

  const MAX_PAYLOAD_CHARS = 120000;
  const rawChunks: Array<{
    tableName: string;
    recordsPayload: string;
    recordCount: number;
    checksum: string;
  }> = [];

  const overallHash = crypto.createHash('sha256');

  for (const tableName of BUSINESS_SYNC_TABLES) {
    if (!tableExists(db, tableName)) continue;

    const cols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
    const hasId = cols.some((c) => c.name === 'id');
    const orderClause = hasId ? 'ORDER BY id ASC' : '';
    const rows = db.prepare(`SELECT * FROM "${tableName}" ${orderClause}`).all() as Array<
      Record<string, unknown>
    >;

    if (rows.length === 0) continue;

    let currentBatchRows: Array<Record<string, unknown>> = [];
    let currentSize = 2;

    const flushChunk = (chunkRows: Array<Record<string, unknown>>) => {
      if (chunkRows.length === 0) return;
      const recordsPayload = JSON.stringify(chunkRows);
      const checksum = crypto.createHash('sha256').update(recordsPayload).digest('hex');
      overallHash.update(`${tableName}:${checksum};`);
      rawChunks.push({
        tableName,
        recordsPayload,
        recordCount: chunkRows.length,
        checksum,
      });
    };

    for (const row of rows) {
      const rowJson = JSON.stringify(row);
      if (currentBatchRows.length > 0 && currentSize + rowJson.length + 2 > MAX_PAYLOAD_CHARS) {
        flushChunk(currentBatchRows);
        currentBatchRows = [];
        currentSize = 2;
      }
      currentBatchRows.push(row);
      currentSize += rowJson.length + 1;
    }

    if (currentBatchRows.length > 0) {
      flushChunk(currentBatchRows);
    }
  }

  if (rawChunks.length === 0) {
    const emptyPayload = '[]';
    const checksum = crypto.createHash('sha256').update(emptyPayload).digest('hex');
    overallHash.update(`accounts:${checksum};`);
    rawChunks.push({
      tableName: 'accounts',
      recordsPayload: emptyPayload,
      recordCount: 0,
      checksum,
    });
  }

  const totalBatches = rawChunks.length;
  let totalRecords = 0;

  const batches: FirebaseSyncBatchPayload[] = rawChunks.map((chunk, idx) => {
    totalRecords += chunk.recordCount;
    const seq = String(idx + 1).padStart(4, '0');
    const safeTable = chunk.tableName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const batchId = `batch_${seq}_${safeTable}`;
    return {
      batchId,
      syncSessionId,
      tableName: chunk.tableName,
      batchIndex: idx,
      totalBatches,
      recordCount: chunk.recordCount,
      recordsPayload: chunk.recordsPayload,
      checksum: chunk.checksum,
    };
  });

  const overallSha256 = overallHash.digest('hex');

  return {
    syncSessionId,
    exportedAt,
    totalRecords,
    totalBatches,
    overallSha256,
    summary,
    batches,
  };
}

function parseTimestampMs(val: unknown): number {
  if (!val || typeof val !== 'string') return 0;
  const normalized = val.includes('T') ? val : `${val.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function valuesDifferForCompare(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return false;
  if (a === null && b === null) return false;
  if (typeof a === 'number' || typeof b === 'number') {
    const na = Number(a ?? 0);
    const nb = Number(b ?? 0);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      return Math.abs(na - nb) > 0.0001;
    }
  }
  return String(a ?? '').trim() !== String(b ?? '').trim();
}

function getChangedColumns(
  tableName: string,
  localRow: Record<string, unknown>,
  cloudRow: Record<string, unknown>,
  colNames: string[],
  fkCols: Set<string>
): string[] {
  const ignore = new Set([
    'id',
    'record_uuid',
    'created_at',
    'updated_at',
    'synced_at',
    'system_operating_mode',
    'last_successful_backup_at',
    'last_successful_cloud_sync_at',
    'last_backup_status',
    'last_cloud_sync_status',
    'pending_local_changes_count',
  ]);
  const changed: string[] = [];
  for (const col of colNames) {
    if (ignore.has(col) || fkCols.has(col)) continue;
    if (cloudRow[col] === undefined) continue;
    if (valuesDifferForCompare(localRow[col], cloudRow[col])) {
      changed.push(col);
    }
  }
  if (changed.length === 0 && tableName === 'company_settings') {
    return [];
  }
  return changed;
}

function recordSyncConflictSafe(
  db: ReturnType<typeof getDatabase>,
  params: {
    tableName: string;
    recordId: string;
    recordLabel: string;
    localUpdatedAt: string | null;
    cloudUpdatedAt: string | null;
    localRow: Record<string, unknown>;
    cloudRow: Record<string, unknown>;
    changedFields: string[];
  }
): boolean {
  try {
    if (!tableExists(db, 'sync_conflicts')) return false;
    const existing = db
      .prepare(
        "SELECT id FROM sync_conflicts WHERE table_name = ? AND record_id = ? AND status = 'unresolved' LIMIT 1"
      )
      .get(params.tableName, params.recordId) as { id: number } | undefined;

    const changedJson = JSON.stringify(params.changedFields);
    const localJson = JSON.stringify(params.localRow);
    const cloudJson = JSON.stringify(params.cloudRow);

    if (existing) {
      db.prepare(
        `UPDATE sync_conflicts
         SET record_label = ?,
             local_updated_at = ?,
             cloud_updated_at = ?,
             local_snapshot_json = ?,
             cloud_snapshot_json = ?,
             changed_fields_json = ?,
             detected_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        params.recordLabel,
        params.localUpdatedAt,
        params.cloudUpdatedAt,
        localJson,
        cloudJson,
        changedJson,
        existing.id
      );
      return false;
    }

    db.prepare(
      `INSERT INTO sync_conflicts (
         table_name, record_id, record_label,
         local_updated_at, cloud_updated_at,
         local_snapshot_json, cloud_snapshot_json, changed_fields_json, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unresolved')`
    ).run(
      params.tableName,
      params.recordId,
      params.recordLabel,
      params.localUpdatedAt,
      params.cloudUpdatedAt,
      localJson,
      cloudJson,
      changedJson
    );
    return true;
  } catch {
    return false;
  }
}

function parseAndValidateBatches(
  batches: Array<{
    batchId?: string;
    syncSessionId?: string;
    tableName: string;
    batchIndex?: number;
    recordCount?: number;
    recordsPayload: string;
    checksum?: string;
  }>
): Map<string, Array<Record<string, unknown>>> {
  const allowedTableSet = new Set<string>(BUSINESS_SYNC_TABLES);
  const rowsByTable = new Map<string, Array<Record<string, unknown>>>();

  for (const batch of batches || []) {
    if (!batch || typeof batch.tableName !== 'string') continue;
    if (!allowedTableSet.has(batch.tableName)) {
      continue;
    }
    const payloadStr = typeof batch.recordsPayload === 'string' ? batch.recordsPayload : '[]';
    if (batch.checksum && batch.checksum !== '00000000') {
      const actualHash = crypto.createHash('sha256').update(payloadStr).digest('hex');
      if (actualHash !== batch.checksum) {
        throw new Error(
          `Data integrity checksum mismatch in batch for table "${batch.tableName}". Operation aborted without modifying data.`
        );
      }
    }

    let parsedRows: unknown;
    try {
      parsedRows = JSON.parse(payloadStr);
    } catch {
      throw new Error(
        `Invalid JSON payload in batch for table "${batch.tableName}". Operation aborted without modifying data.`
      );
    }

    if (!Array.isArray(parsedRows)) continue;
    const list = rowsByTable.get(batch.tableName) || [];
    for (const r of parsedRows) {
      if (r && typeof r === 'object') {
        list.push(r as Record<string, unknown>);
      }
    }
    rowsByTable.set(batch.tableName, list);
  }

  return rowsByTable;
}

interface TombstoneLookup {
  uuids: Set<string>;
  txIds: Set<string>;
  natKeys: Set<string>;
  legacyRecordIds: Set<string>;
}

function buildTombstoneLookup(
  db: ReturnType<typeof getDatabase>,
  extraIncomingTombstones: Array<Record<string, unknown>> = []
): Map<string, TombstoneLookup> {
  const byTable = new Map<string, TombstoneLookup>();
  const ensureEntry = (tbl: string): TombstoneLookup => {
    let entry = byTable.get(tbl);
    if (!entry) {
      entry = {
        uuids: new Set(),
        txIds: new Set(),
        natKeys: new Set(),
        legacyRecordIds: new Set(),
      };
      byTable.set(tbl, entry);
    }
    return entry;
  };

  const addTombstone = (t: Record<string, unknown>) => {
    const tbl = String(t.table_name || t.entity_type || '').trim();
    if (!tbl) return;
    const entry = ensureEntry(tbl);
    const rUuid = t.record_uuid ? String(t.record_uuid).trim() : '';
    const txId = t.client_tx_id ? String(t.client_tx_id).trim() : '';
    const natKey = t.natural_key ? String(t.natural_key).trim() : '';
    const recId = t.record_id ?? t.entity_id;
    if (rUuid) entry.uuids.add(rUuid);
    if (txId) entry.txIds.add(txId);
    if (natKey) entry.natKeys.add(natKey);
    // Legacy numeric-ID-only fallback ONLY if the tombstone has zero UUID/tx/natural keys
    if (!rUuid && !txId && !natKey && recId !== undefined && recId !== null && String(recId).trim() !== '') {
      entry.legacyRecordIds.add(String(recId).trim());
    }
  };

  if (tableExists(db, 'sync_tombstones')) {
    const localTombs = db.prepare('SELECT * FROM sync_tombstones').all() as Array<
      Record<string, unknown>
    >;
    for (const t of localTombs) addTombstone(t);
  }
  for (const t of extraIncomingTombstones) {
    addTombstone(t);
  }
  return byTable;
}

function extractNaturalKeyValue(tableName: string, row: Record<string, unknown>): string | null {
  const natCols = TABLE_NATURAL_UNIQUE_COLUMNS[tableName];
  if (natCols && natCols.length > 0) {
    for (const col of natCols) {
      if (col === 'client_request_id' || col === 'client_tx_id') continue;
      const val = row[col];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
  }
  if (tableName === 'inventory' && row.item_id !== undefined && row.item_id !== null) {
    return `${String(row.item_id)}|${String(row.batch_number || '')}|${String(row.expiry_date || '')}`;
  }
  return null;
}

function isRowTombstoned(
  tableName: string,
  row: Record<string, unknown>,
  tombMap: Map<string, TombstoneLookup>
): boolean {
  const lookup = tombMap.get(tableName);
  if (!lookup) return false;

  const rUuid = row.record_uuid ? String(row.record_uuid).trim() : '';
  if (rUuid && lookup.uuids.has(rUuid)) return true;

  const txVal = String(row.client_request_id || row.client_tx_id || '').trim();
  if (txVal && (lookup.txIds.has(txVal) || lookup.uuids.has(txVal))) return true;

  const natVal = extractNaturalKeyValue(tableName, row);
  if (natVal && lookup.natKeys.has(natVal)) return true;

  if (!rUuid && !txVal && row.id !== undefined && row.id !== null) {
    if (lookup.legacyRecordIds.has(String(row.id).trim())) return true;
  }
  return false;
}

function remapRowForeignKeys(
  tableName: string,
  rawRow: Record<string, unknown>,
  idMap: SyncIdMap
): Record<string, unknown> {
  const fkSpec = TABLE_FOREIGN_KEY_MAP[tableName];
  if (!fkSpec) return { ...rawRow };
  const out: Record<string, unknown> = { ...rawRow };
  for (const [fkCol, targetTable] of Object.entries(fkSpec)) {
    const val = out[fkCol];
    if (val === undefined || val === null) continue;
    const numVal = Number(val);
    if (!Number.isFinite(numVal) || numVal <= 0) continue;
    const mapped = idMap.get(targetTable)?.get(numVal);
    if (mapped !== undefined && mapped > 0) {
      out[fkCol] = mapped;
    }
  }
  return out;
}

/**
 * Matches an incoming cloud row to a local SQLite row WITHOUT relying on numeric auto-increment IDs alone.
 * Order: Singleton -> record_uuid -> client_request_id/client_tx_id -> Natural Unique Keys -> Composite Keys.
 */
function findMatchingLocalRow(
  db: ReturnType<typeof getDatabase>,
  tableName: string,
  row: Record<string, unknown>,
  colSet: Set<string>
): Record<string, unknown> | undefined {
  if (tableName === 'company_settings' || tableName === 'advance_tax_settings') {
    return db
      .prepare(`SELECT * FROM "${tableName}" ORDER BY id ASC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
  }

  // 1. Match by permanent UUID
  if (colSet.has('record_uuid') && row.record_uuid) {
    const rUuid = String(row.record_uuid).trim();
    if (rUuid) {
      const hit = db
        .prepare(`SELECT * FROM "${tableName}" WHERE record_uuid = ? LIMIT 1`)
        .get(rUuid) as Record<string, unknown> | undefined;
      if (hit) return hit;
    }
  }

  // 2. Match by immutable client transaction IDs
  for (const txCol of ['client_request_id', 'client_tx_id']) {
    if (colSet.has(txCol) && row[txCol]) {
      const txVal = String(row[txCol]).trim();
      if (txVal) {
        const hit = db
          .prepare(`SELECT * FROM "${tableName}" WHERE "${txCol}" = ? LIMIT 1`)
          .get(txVal) as Record<string, unknown> | undefined;
        if (hit) return hit;
      }
    }
  }

  // Also cross-match record_uuid against client_request_id / client_tx_id for rows upgraded at different times
  const fallbackTx = String(row.record_uuid || row.client_request_id || row.client_tx_id || '').trim();
  if (fallbackTx) {
    if (colSet.has('client_request_id')) {
      const hit = db
        .prepare(`SELECT * FROM "${tableName}" WHERE client_request_id = ? LIMIT 1`)
        .get(fallbackTx) as Record<string, unknown> | undefined;
      if (hit) return hit;
    }
    if (colSet.has('client_tx_id')) {
      const hit = db
        .prepare(`SELECT * FROM "${tableName}" WHERE client_tx_id = ? LIMIT 1`)
        .get(fallbackTx) as Record<string, unknown> | undefined;
      if (hit) return hit;
    }
  }

  // 3. Match by table natural unique keys (e.g., item_code, account_code, invoice_number, bill_number, voucher_number)
  const naturalCols = (TABLE_NATURAL_UNIQUE_COLUMNS[tableName] || []).filter((c) =>
    colSet.has(c)
  );
  for (const natCol of naturalCols) {
    const natVal = row[natCol];
    if (natVal !== undefined && natVal !== null && String(natVal).trim() !== '') {
      const useCaseInsensitive = ['item_code', 'account_code', 'employee_code', 'salesman_code'].includes(
        natCol
      );
      const hit = db
        .prepare(
          useCaseInsensitive
            ? `SELECT * FROM "${tableName}" WHERE LOWER("${natCol}") = LOWER(?) LIMIT 1`
            : `SELECT * FROM "${tableName}" WHERE "${natCol}" = ? LIMIT 1`
        )
        .get(String(natVal).trim()) as Record<string, unknown> | undefined;
      if (hit) return hit;
    }
  }

  // 4. Composite natural match for inventory (remapped item_id + batch_number + expiry_date [+ is_gift_stock])
  if (
    tableName === 'inventory' &&
    row.item_id !== undefined &&
    row.item_id !== null &&
    colSet.has('item_id') &&
    colSet.has('batch_number')
  ) {
    const hasGiftCol = colSet.has('is_gift_stock');
    const hit = db
      .prepare(
        `SELECT * FROM inventory
         WHERE item_id = ?
           AND COALESCE(batch_number, '') = COALESCE(?, '')
           AND COALESCE(expiry_date, '') = COALESCE(?, '')
           ${hasGiftCol ? 'AND COALESCE(is_gift_stock, 0) = COALESCE(?, 0)' : ''}
         LIMIT 1`
      )
      .get(
        ...(hasGiftCol
          ? [row.item_id, row.batch_number ?? '', row.expiry_date ?? '', row.is_gift_stock ?? 0]
          : [row.item_id, row.batch_number ?? '', row.expiry_date ?? ''])
      ) as Record<string, unknown> | undefined;
    if (hit) return hit;
  }

  return undefined;
}

function resolveRowIdentityKey(tableName: string, row: Record<string, unknown>): string {
  const rUuid = row.record_uuid ? String(row.record_uuid).trim() : '';
  if (rUuid) return `uuid:${rUuid}`;
  const tx = String(row.client_request_id || row.client_tx_id || '').trim();
  if (tx) return `tx:${tx}`;
  const nat = extractNaturalKeyValue(tableName, row);
  if (nat) return `nat:${nat.toLowerCase()}`;
  return `id:${String(row.id ?? '0')}`;
}

/**
 * Compares existing Firebase cloud batches against Local SQLite BEFORE uploading or merging.
 * Generates a full comparison & conflict report using permanent UUIDs and natural keys (never blind numeric IDs).
 */
export function compareBusinessTransactionsWithFirebase(params: {
  batches: Array<{
    batchId?: string;
    syncSessionId?: string;
    tableName: string;
    batchIndex?: number;
    recordCount?: number;
    recordsPayload: string;
    checksum?: string;
  }>;
}): {
  success: boolean;
  safeToUpload: boolean;
  canMergeTwoWay: boolean;
  cloudTotalRecords: number;
  localTotalRecords: number;
  cloudOnlyCount: number;
  localOnlyCount: number;
  cloudNewerCount: number;
  localNewerCount: number;
  tombstonedCount: number;
  conflictCount: number;
  localNewerOrOnlyCount: number;
  tableBreakdown: Array<{
    tableName: string;
    localCount: number;
    cloudCount: number;
    newLocal: number;
    newCloud: number;
    conflicts: number;
  }>;
  conflictsPreview: Array<{
    tableName: string;
    recordId: string;
    recordLabel: string;
    changedFields: string[];
    localUpdatedAt: string | null;
    cloudUpdatedAt: string | null;
  }>;
  message: string;
} {
  if (!isDatabaseOpen()) {
    throw new Error('Local SQLite database is not open.');
  }

  const db = getDatabase();
  ensureMissingRecordUuids(db);

  const summary = getLocalBusinessDataSummary();
  const rowsByTable = parseAndValidateBatches(params.batches || []);

  let cloudTotalRecords = 0;
  for (const [tbl, rows] of rowsByTable.entries()) {
    if (tbl !== 'sync_tombstones') {
      cloudTotalRecords += rows.length;
    }
  }

  if (cloudTotalRecords === 0) {
    return {
      success: true,
      safeToUpload: true,
      canMergeTwoWay: true,
      cloudTotalRecords: 0,
      localTotalRecords: summary.totalBusinessRecords,
      cloudOnlyCount: 0,
      localOnlyCount: summary.totalBusinessRecords,
      cloudNewerCount: 0,
      localNewerCount: 0,
      tombstonedCount: 0,
      conflictCount: 0,
      localNewerOrOnlyCount: summary.totalBusinessRecords,
      tableBreakdown: [],
      conflictsPreview: [],
      message: 'Cloud store has no prior records. Safe to upload verified Local SQLite snapshot.',
    };
  }

  const incomingTombs = rowsByTable.get('sync_tombstones') || [];
  const tombMap = buildTombstoneLookup(db, incomingTombs);

  const simIdMap: SyncIdMap = new Map();
  let cloudOnlyCount = 0;
  let localOnlyCount = 0;
  let cloudNewerCount = 0;
  let localNewerCount = 0;
  let tombstonedCount = 0;
  let conflictCount = 0;
  const tableBreakdown: Array<{
    tableName: string;
    localCount: number;
    cloudCount: number;
    newLocal: number;
    newCloud: number;
    conflicts: number;
  }> = [];
  const conflictsPreview: Array<{
    tableName: string;
    recordId: string;
    recordLabel: string;
    changedFields: string[];
    localUpdatedAt: string | null;
    cloudUpdatedAt: string | null;
  }> = [];

  for (const tableName of BUSINESS_SYNC_TABLES) {
    if (tableName === 'sync_tombstones') continue;
    if (!tableExists(db, tableName)) continue;

    const cloudRows = rowsByTable.get(tableName) || [];
    const localRows = db.prepare(`SELECT * FROM "${tableName}"`).all() as Array<
      Record<string, unknown>
    >;

    if (cloudRows.length === 0 && localRows.length === 0) continue;

    const colsInfo = db
      .prepare(`PRAGMA table_info("${tableName}")`)
      .all() as Array<{ name: string }>;
    if (colsInfo.length === 0) continue;

    const colNames = colsInfo.map((c) => c.name);
    const colSet = new Set(colNames);
    const hasUpdatedAt = colSet.has('updated_at');
    const hasCreatedAt = colSet.has('created_at');
    const fkCols = new Set(Object.keys(TABLE_FOREIGN_KEY_MAP[tableName] || {}));

    const tblIdMap = new Map<number, number>();
    simIdMap.set(tableName, tblIdMap);

    const matchedLocalIdentityKeys = new Set<string>();
    let tblNewCloud = 0;
    let tblConflicts = 0;

    for (const rawRow of cloudRows) {
      const row = remapRowForeignKeys(tableName, rawRow, simIdMap);

      if (isRowTombstoned(tableName, row, tombMap)) {
        tombstonedCount += 1;
        continue;
      }

      const existingLocal = findMatchingLocalRow(db, tableName, row, colSet);

      if (!existingLocal) {
        cloudOnlyCount += 1;
        tblNewCloud += 1;
        continue;
      }

      if (row.id !== undefined && row.id !== null && existingLocal.id !== undefined) {
        const cid = Number(row.id);
        const lid = Number(existingLocal.id);
        if (cid > 0 && lid > 0) tblIdMap.set(cid, lid);
      }

      matchedLocalIdentityKeys.add(resolveRowIdentityKey(tableName, existingLocal));

      const changed = getChangedColumns(tableName, existingLocal, row, colNames, fkCols);
      if (changed.length === 0) continue;

      const localTimeMs = hasUpdatedAt
        ? parseTimestampMs(existingLocal.updated_at || existingLocal.created_at)
        : hasCreatedAt
        ? parseTimestampMs(existingLocal.created_at)
        : 0;
      const cloudTimeMs = hasUpdatedAt
        ? parseTimestampMs(row.updated_at || row.created_at)
        : hasCreatedAt
        ? parseTimestampMs(row.created_at)
        : 0;

      if (cloudTimeMs > localTimeMs && cloudTimeMs > 0) {
        cloudNewerCount += 1;
        conflictCount += 1;
        tblConflicts += 1;
      } else if (localTimeMs > cloudTimeMs && localTimeMs > 0) {
        localNewerCount += 1;
      } else {
        conflictCount += 1;
        tblConflicts += 1;
      }

      if (cloudTimeMs >= localTimeMs || localTimeMs === 0 || cloudTimeMs === 0) {
        const recId = String(existingLocal.id ?? row.id ?? '1');
        const recLabel = String(
          existingLocal.item_name ||
            existingLocal.account_name ||
            existingLocal.invoice_number ||
            existingLocal.bill_number ||
            existingLocal.voucher_number ||
            existingLocal.store_name ||
            `${tableName}#${recId}`
        );
        if (conflictsPreview.length < 25) {
          conflictsPreview.push({
            tableName,
            recordId: recId,
            recordLabel: recLabel,
            changedFields: changed,
            localUpdatedAt: existingLocal.updated_at ? String(existingLocal.updated_at) : null,
            cloudUpdatedAt: row.updated_at ? String(row.updated_at) : null,
          });
        }
        recordSyncConflictSafe(db, {
          tableName,
          recordId: recId,
          recordLabel: recLabel,
          localUpdatedAt: existingLocal.updated_at ? String(existingLocal.updated_at) : null,
          cloudUpdatedAt: row.updated_at ? String(row.updated_at) : null,
          localRow: existingLocal,
          cloudRow: row,
          changedFields: changed,
        });
      }
    }

    let tblNewLocal = 0;
    for (const loc of localRows) {
      if (isRowTombstoned(tableName, loc, tombMap)) continue;
      const idKey = resolveRowIdentityKey(tableName, loc);
      if (!matchedLocalIdentityKeys.has(idKey)) {
        localOnlyCount += 1;
        tblNewLocal += 1;
      }
    }

    if (tblNewCloud > 0 || tblNewLocal > 0 || tblConflicts > 0) {
      tableBreakdown.push({
        tableName,
        localCount: localRows.length,
        cloudCount: cloudRows.length,
        newLocal: tblNewLocal,
        newCloud: tblNewCloud,
        conflicts: tblConflicts,
      });
    }
  }

  const localHasNoTransactions =
    summary.salesCount === 0 &&
    summary.purchasesCount === 0 &&
    summary.itemsCount === 0 &&
    summary.cashBookVouchersCount === 0 &&
    summary.journalEntriesCount === 0 &&
    summary.accountsCount <= 36;

  const cloudSalesCount = (rowsByTable.get('sales') || []).length;
  const cloudItemsCount = (rowsByTable.get('items') || []).length;
  const cloudPurchasesCount = (rowsByTable.get('purchases') || []).length;
  const cloudAccountsCount = (rowsByTable.get('accounts') || []).length;
  const cloudHasBusinessData =
    cloudSalesCount > 0 ||
    cloudItemsCount > 0 ||
    cloudPurchasesCount > 0 ||
    cloudAccountsCount > 36 ||
    cloudOnlyCount > 0;

  let safeToUpload = true;
  let message = `Comparison complete: Local (${summary.totalBusinessRecords} records, ${localOnlyCount} new local) is ready to upload to Cloud (${cloudTotalRecords} records).`;

  if (localHasNoTransactions && cloudHasBusinessData) {
    safeToUpload = false;
    message = `Upload blocked to protect existing Cloud data: Local SQLite currently has no business transactions while Firebase Cloud holds ${cloudTotalRecords} record(s). Use Two-Way Manual Sync or Restore from Firebase first.`;
  } else if (cloudOnlyCount > 0 || cloudNewerCount > 0) {
    safeToUpload = false;
    message = `Cloud holds ${cloudOnlyCount} missing local record(s) and ${cloudNewerCount} newer cloud record(s) (${conflictCount} conflict(s)). Two-Way Sync will safely download & merge those before uploading local records (${localOnlyCount} new local).`;
  }

  return {
    success: true,
    safeToUpload,
    canMergeTwoWay: true,
    cloudTotalRecords,
    localTotalRecords: summary.totalBusinessRecords,
    cloudOnlyCount,
    localOnlyCount,
    cloudNewerCount,
    localNewerCount,
    tombstonedCount,
    conflictCount,
    localNewerOrOnlyCount: localOnlyCount + localNewerCount,
    tableBreakdown,
    conflictsPreview,
    message,
  };
}

/**
 * Deletes a single local record confirmed tombstoned (matched strictly by UUID / client_tx_id / natural key),
 * cleaning up direct child lines so GL & invoice integrity stays intact.
 */
function deleteLocalRecordForTombstone(
  db: ReturnType<typeof getDatabase>,
  tableName: string,
  localRow: Record<string, unknown>
): boolean {
  const localId = localRow.id;
  if (localId === undefined || localId === null) return false;

  const childCleanups: Record<string, Array<{ child: string; fk: string }>> = {
    sales: [{ child: 'sale_items', fk: 'sale_id' }],
    purchases: [{ child: 'purchase_items', fk: 'purchase_id' }],
    sale_returns: [{ child: 'sale_return_items', fk: 'sale_return_id' }],
    purchase_returns: [{ child: 'purchase_return_items', fk: 'purchase_return_id' }],
    journal_entries: [{ child: 'journal_entry_lines', fk: 'journal_entry_id' }],
    accounting_vouchers: [{ child: 'accounting_voucher_lines', fk: 'voucher_id' }],
    stock_adjustments: [{ child: 'stock_adjustment_items', fk: 'adjustment_id' }],
    stock_transfers: [{ child: 'stock_transfer_items', fk: 'transfer_id' }],
    physical_verifications: [{ child: 'physical_verification_items', fk: 'verification_id' }],
    local_udhar_persons: [{ child: 'local_udhar_transactions', fk: 'person_id' }],
  };

  for (const dep of childCleanups[tableName] || []) {
    if (tableExists(db, dep.child)) {
      db.prepare(`DELETE FROM "${dep.child}" WHERE "${dep.fk}" = ?`).run(localId);
    }
  }

  const info = db.prepare(`DELETE FROM "${tableName}" WHERE id = ?`).run(localId);
  return info.changes > 0;
}

/**
 * Restores and merges business transactions downloaded from Firebase Firestore into Local SQLite.
 *
 * SAFETY & INTEGRITY GUARANTEES:
 * 1. Acquires single-flight server sync lock so two simultaneous restores/syncs cannot interleave.
 * 2. Automatically creates a full verified local SQLite backup before modifying any data.
 * 3. Never deletes or truncates existing live accounts/items/transactions unless backed by a verified UUID/natural-key tombstone.
 * 4. Executes inside a single atomic SQLite transaction with automatic rollback on any error.
 * 5. Matches records by record_uuid -> client_request_id/client_tx_id -> natural keys (NEVER numeric id alone).
 * 6. Remaps all parent & child foreign keys via `idMap` so multi-device auto-increment collisions never corrupt links.
 * 7. Applies Pass 2 forward/cyclic FK patching, recalculates all account balances, verifies GL debit=credit, and updates sqlite_sequence.
 */
export function restoreBusinessTransactionsFromFirebase(params: {
  batches: Array<{
    batchId?: string;
    syncSessionId?: string;
    tableName: string;
    batchIndex?: number;
    recordCount?: number;
    recordsPayload: string;
    checksum?: string;
  }>;
  initiatedBy?: string;
  skipHistoryLog?: boolean;
  lockId?: string;
}): {
  success: boolean;
  preRestoreBackup: BackupRecord;
  insertedCount: number;
  updatedCount: number;
  deletedByTombstoneCount: number;
  conflictsDetected: number;
  skippedDuplicateOrNewerLocalCount: number;
  skippedTombstonedCount: number;
  tablesProcessed: number;
  verificationPassed: boolean;
  summaryAfterRestore: BusinessDataSummary;
  message: string;
} {
  if (!isDatabaseOpen()) {
    throw new Error('Local SQLite database is not open.');
  }

  const currentLockState = getFirebaseSyncLockState();
  const reusingCallerLock = Boolean(
    params.lockId && currentLockState.locked && currentLockState.lock?.lockId === params.lockId
  );
  const lock = reusingCallerLock
    ? currentLockState.lock!
    : acquireFirebaseSyncLock({
        operation: 'restore_merge',
        owner: params.initiatedBy || 'Super Admin',
        lockId: params.lockId,
      });

  try {
    // 1. Validate all incoming batches & checksums before touching SQLite
    const rowsByTable = parseAndValidateBatches(params.batches || []);

    // 2. Create mandatory pre-restore local SQLite safety backup
    const preRestoreBackup = createDatabaseBackup({
      backupType: 'pre_restore_safety',
      createdBy: params.initiatedBy || 'Super Admin',
      notes: 'Automatic safety backup created prior to manual restoration/merge from Firebase',
    });

    const db = getDatabase();
    ensureMissingRecordUuids(db);

    const pendingTxIds = new Set<string>();
    const pendingTableRecordKeys = new Set<string>();
    try {
      if (tableExists(db, 'pending_cloud_sync_queue')) {
        const pendingRows = db
          .prepare('SELECT table_name, record_id, client_tx_id FROM pending_cloud_sync_queue WHERE synced = 0')
          .all() as Array<{
          table_name: string | null;
          record_id: string | null;
          client_tx_id: string | null;
        }>;
        for (const pr of pendingRows) {
          if (pr.client_tx_id) pendingTxIds.add(String(pr.client_tx_id).trim());
          if (pr.table_name && pr.record_id) {
            pendingTableRecordKeys.add(`${pr.table_name}:${pr.record_id}`);
          }
        }
      }
    } catch {
      // ignore
    }

    let insertedCount = 0;
    let updatedCount = 0;
    let deletedByTombstoneCount = 0;
    let conflictsDetected = 0;
    let skippedDuplicateOrNewerLocalCount = 0;
    let skippedTombstonedCount = 0;
    let tablesProcessed = 0;

    const idMap: SyncIdMap = new Map();
    const touchedAccountIds = new Set<number>();

    // 3. Execute atomic non-destructive merge inside SQLite transaction
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      const runAtomicMerge = db.transaction(() => {
        // Step A: Register incoming sync_tombstones (deduplicated by table + UUID/tx/record_id)
        const incomingTombstones = rowsByTable.get('sync_tombstones') || [];
        if (incomingTombstones.length > 0 && tableExists(db, 'sync_tombstones')) {
          const findExistingTomb = db.prepare(`
            SELECT id FROM sync_tombstones
            WHERE table_name = ?
              AND (
                (? IS NOT NULL AND record_uuid = ?)
                OR (? IS NOT NULL AND client_tx_id = ?)
                OR (record_uuid IS NULL AND client_tx_id IS NULL AND record_id = ?)
              )
            LIMIT 1
          `);
          const insertTomb = db.prepare(`
            INSERT INTO sync_tombstones (table_name, record_id, client_tx_id, record_uuid, natural_key, sync_session_id, deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
          `);

          for (const t of incomingTombstones) {
            const tbl = String(t.table_name || t.entity_type || '').trim();
            const recId = t.record_id ?? t.entity_id;
            if (!tbl || recId === undefined || recId === null) continue;
            const rUuid = t.record_uuid ? String(t.record_uuid).trim() || null : null;
            const txId = t.client_tx_id ? String(t.client_tx_id).trim() || null : null;
            const natKey = t.natural_key ? String(t.natural_key).trim() || null : null;
            const sessId = t.sync_session_id ? String(t.sync_session_id).trim() || null : null;

            const exists = findExistingTomb.get(tbl, rUuid, rUuid, txId, txId, String(recId));
            if (!exists) {
              insertTomb.run(
                tbl,
                String(recId),
                txId,
                rUuid,
                natKey,
                sessId,
                t.deleted_at ? String(t.deleted_at) : null
              );
            }

            // Apply verified tombstone deletion locally ONLY when matched by UUID, client_tx_id, or natural_key
            if ((rUuid || txId || natKey) && tableExists(db, tbl)) {
              const tCols = (
                db.prepare(`PRAGMA table_info("${tbl}")`).all() as Array<{ name: string }>
              ).map((c) => c.name);
              const tColSet = new Set(tCols);
              let liveMatch: Record<string, unknown> | undefined;
              if (rUuid && tColSet.has('record_uuid')) {
                liveMatch = db
                  .prepare(`SELECT * FROM "${tbl}" WHERE record_uuid = ? LIMIT 1`)
                  .get(rUuid) as Record<string, unknown> | undefined;
              }
              if (!liveMatch && txId) {
                for (const tc of ['client_request_id', 'client_tx_id']) {
                  if (tColSet.has(tc)) {
                    liveMatch = db
                      .prepare(`SELECT * FROM "${tbl}" WHERE "${tc}" = ? LIMIT 1`)
                      .get(txId) as Record<string, unknown> | undefined;
                    if (liveMatch) break;
                  }
                }
              }
              if (!liveMatch && natKey) {
                const natCols = (TABLE_NATURAL_UNIQUE_COLUMNS[tbl] || []).filter((c) =>
                  tColSet.has(c)
                );
                for (const nc of natCols) {
                  liveMatch = db
                    .prepare(`SELECT * FROM "${tbl}" WHERE "${nc}" = ? LIMIT 1`)
                    .get(natKey) as Record<string, unknown> | undefined;
                  if (liveMatch) break;
                }
              }

              if (liveMatch) {
                const liveTx = String(
                  liveMatch.client_request_id || liveMatch.client_tx_id || liveMatch.record_uuid || ''
                ).trim();
                const isDirty =
                  (liveTx && pendingTxIds.has(liveTx)) ||
                  (liveMatch.id !== undefined &&
                    pendingTableRecordKeys.has(`${tbl}:${String(liveMatch.id)}`));
                const tombMs = parseTimestampMs(t.deleted_at);
                const liveMs = parseTimestampMs(liveMatch.updated_at || liveMatch.created_at);
                // Do not delete locally modified record if local edit is strictly newer than tombstone
                if (!isDirty && !(liveMs > 0 && tombMs > 0 && liveMs > tombMs)) {
                  if (deleteLocalRecordForTombstone(db, tbl, liveMatch)) {
                    deletedByTombstoneCount += 1;
                  }
                }
              }
            }
          }
        }

        // Deduplicate sync_tombstones by (table_name, record_uuid) if delete triggers appended duplicates
        if (tableExists(db, 'sync_tombstones')) {
          db.exec(`
            DELETE FROM sync_tombstones
            WHERE record_uuid IS NOT NULL AND TRIM(record_uuid) != ''
              AND id NOT IN (
                SELECT MIN(id) FROM sync_tombstones
                WHERE record_uuid IS NOT NULL AND TRIM(record_uuid) != ''
                GROUP BY table_name, record_uuid
              );
          `);
        }

        const tombMap = buildTombstoneLookup(db);

        // Step B: Merge all tables in topological order with full FK remapping
        for (const tableName of BUSINESS_SYNC_TABLES) {
          if (tableName === 'sync_tombstones') continue;
          const incomingRows = rowsByTable.get(tableName);
          if (!incomingRows || incomingRows.length === 0) continue;
          if (!tableExists(db, tableName)) continue;

          tablesProcessed += 1;

          const colsInfo = db
            .prepare(`PRAGMA table_info("${tableName}")`)
            .all() as Array<{ name: string; pk: number }>;
          if (colsInfo.length === 0) continue;

          const colNames = colsInfo.map((c) => c.name);
          const colSet = new Set(colNames);
          const hasIdCol = colSet.has('id');
          const hasUpdatedAt = colSet.has('updated_at');
          const hasCreatedAt = colSet.has('created_at');
          const fkCols = new Set(Object.keys(TABLE_FOREIGN_KEY_MAP[tableName] || {}));

          const tblIdMap = new Map<number, number>();
          idMap.set(tableName, tblIdMap);

          for (const rawRow of incomingRows) {
            const cloudId =
              rawRow.id !== undefined && rawRow.id !== null ? Number(rawRow.id) : 0;

            // Remap all known parent FKs before matching composite keys or inserting
            const row = remapRowForeignKeys(tableName, rawRow, idMap);

            if (isRowTombstoned(tableName, row, tombMap)) {
              skippedTombstonedCount += 1;
              continue;
            }

            // Locate existing local record strictly via record_uuid -> client_tx -> natural keys
            const existingLocal = findMatchingLocalRow(db, tableName, row, colSet);
            const presentCols = colNames.filter((c) => row[c] !== undefined);
            if (presentCols.length === 0) continue;

            if (!existingLocal) {
              // Ensure colliding numeric IDs on different devices NEVER trigger INSERT OR IGNORE failure or overwrite!
              let colsToInsert = [...presentCols];
              let idOccupied = false;
              if (hasIdCol && cloudId > 0) {
                const occ = db
                  .prepare(`SELECT 1 FROM "${tableName}" WHERE id = ? LIMIT 1`)
                  .get(cloudId);
                if (occ) idOccupied = true;
              }
              if (idOccupied || (hasIdCol && (!cloudId || cloudId >= 1_000_000_000_000))) {
                colsToInsert = colsToInsert.filter((c) => c !== 'id');
              }

              // Guarantee record_uuid on insert
              if (colSet.has('record_uuid') && !colsToInsert.includes('record_uuid')) {
                colsToInsert.push('record_uuid');
                row.record_uuid =
                  row.record_uuid || row.client_request_id || row.client_tx_id || crypto.randomUUID();
              } else if (
                colSet.has('record_uuid') &&
                (!row.record_uuid || String(row.record_uuid).trim() === '')
              ) {
                row.record_uuid =
                  row.client_request_id || row.client_tx_id || crypto.randomUUID();
              }

              const insertColsSql = colsToInsert.map((c) => `"${c}"`).join(', ');
              const placeholders = colsToInsert.map(() => '?').join(', ');
              const values = colsToInsert.map((c) => (row[c] === undefined ? null : row[c]));
              const info = db
                .prepare(`INSERT OR IGNORE INTO "${tableName}" (${insertColsSql}) VALUES (${placeholders})`)
                .run(...values);

              if (info.changes > 0) {
                insertedCount += 1;
                const newLocalId =
                  !idOccupied && cloudId > 0
                    ? cloudId
                    : Number(info.lastInsertRowid || 0);
                if (cloudId > 0 && newLocalId > 0) {
                  tblIdMap.set(cloudId, newLocalId);
                }
                if (tableName === 'accounts' && newLocalId > 0) {
                  touchedAccountIds.add(newLocalId);
                }
                if (tableName === 'journal_entry_lines' && Number(row.account_id) > 0) {
                  touchedAccountIds.add(Number(row.account_id));
                }
                if (tableName === 'cash_book_vouchers') {
                  if (Number(row.head_account_id) > 0) touchedAccountIds.add(Number(row.head_account_id));
                  if (Number(row.cash_bank_account_id) > 0)
                    touchedAccountIds.add(Number(row.cash_bank_account_id));
                }
              } else {
                skippedDuplicateOrNewerLocalCount += 1;
              }
            } else {
              // Record mapping from cloud ID -> existing local ID for all downstream FKs!
              const localId = Number(existingLocal.id || 0);
              if (cloudId > 0 && localId > 0) {
                tblIdMap.set(cloudId, localId);
              }

              const changedFields = getChangedColumns(
                tableName,
                existingLocal,
                row,
                colNames,
                fkCols
              );
              if (changedFields.length === 0) {
                // Backfill record_uuid locally if local lacked it while cloud had it
                if (
                  colSet.has('record_uuid') &&
                  (!existingLocal.record_uuid || String(existingLocal.record_uuid).trim() === '') &&
                  row.record_uuid &&
                  hasIdCol &&
                  localId > 0
                ) {
                  db.prepare(`UPDATE "${tableName}" SET record_uuid = ? WHERE id = ?`).run(
                    String(row.record_uuid),
                    localId
                  );
                }
                skippedDuplicateOrNewerLocalCount += 1;
                continue;
              }

              const localTimeMs = hasUpdatedAt
                ? parseTimestampMs(existingLocal.updated_at || existingLocal.created_at)
                : hasCreatedAt
                ? parseTimestampMs(existingLocal.created_at)
                : 0;
              const cloudTimeMs = hasUpdatedAt
                ? parseTimestampMs(row.updated_at || row.created_at)
                : hasCreatedAt
                ? parseTimestampMs(row.created_at)
                : 0;

              const txKey = String(
                existingLocal.record_uuid || existingLocal.client_request_id || existingLocal.client_tx_id || ''
              ).trim();
              const isLocallyDirty =
                (txKey && pendingTxIds.has(txKey)) ||
                (existingLocal.id !== undefined &&
                  pendingTableRecordKeys.has(`${tableName}:${String(existingLocal.id)}`));

              const cloudStrictlyNewerClean =
                !isLocallyDirty && cloudTimeMs > 0 && localTimeMs > 0 && cloudTimeMs > localTimeMs;

              if (cloudStrictlyNewerClean) {
                // Update non-ID columns using remapped FKs; preserve local permanent record_uuid if already set
                const mutableCols = presentCols.filter((c) => c !== 'id' && c !== 'record_uuid');
                if (mutableCols.length > 0 && hasIdCol && localId > 0) {
                  const setClause = mutableCols.map((c) => `"${c}" = ?`).join(', ');
                  const values = mutableCols.map((c) => (row[c] === undefined ? null : row[c]));
                  const info = db
                    .prepare(`UPDATE "${tableName}" SET ${setClause} WHERE id = ?`)
                    .run(...values, localId);
                  if (info.changes > 0) {
                    updatedCount += 1;
                    if (tableName === 'accounts') touchedAccountIds.add(localId);
                    if (tableName === 'journal_entry_lines' && Number(row.account_id) > 0) {
                      touchedAccountIds.add(Number(row.account_id));
                    }
                  } else {
                    skippedDuplicateOrNewerLocalCount += 1;
                  }
                } else {
                  skippedDuplicateOrNewerLocalCount += 1;
                }
              } else {
                const recId = String(existingLocal.id ?? row.id ?? '1');
                const recLabel = String(
                  existingLocal.item_name ||
                    existingLocal.account_name ||
                    existingLocal.invoice_number ||
                    existingLocal.bill_number ||
                    existingLocal.voucher_number ||
                    existingLocal.store_name ||
                    `${tableName}#${recId}`
                );
                const isTrueConflict =
                  isLocallyDirty || cloudTimeMs >= localTimeMs || cloudTimeMs === 0 || localTimeMs === 0;
                if (isTrueConflict) {
                  recordSyncConflictSafe(db, {
                    tableName,
                    recordId: recId,
                    recordLabel: recLabel,
                    localUpdatedAt: existingLocal.updated_at ? String(existingLocal.updated_at) : null,
                    cloudUpdatedAt: row.updated_at ? String(row.updated_at) : null,
                    localRow: existingLocal,
                    cloudRow: row,
                    changedFields,
                  });
                  conflictsDetected += 1;
                }
                skippedDuplicateOrNewerLocalCount += 1;
              }
            }
          }

          if (hasIdCol) {
            try {
              const maxRow = db
                .prepare(`SELECT COALESCE(MAX(id), 0) as maxId FROM "${tableName}"`)
                .get() as { maxId: number } | undefined;
              const maxId = Number(maxRow?.maxId || 0);
              if (maxId > 0) {
                const seqExists = db
                  .prepare('SELECT 1 FROM sqlite_sequence WHERE name = ? LIMIT 1')
                  .get(tableName);
                if (seqExists) {
                  db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(
                    maxId,
                    tableName
                  );
                } else {
                  db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(
                    tableName,
                    maxId
                  );
                }
              }
            } catch {
              // table may not use AUTOINCREMENT
            }
          }
        }

        // Step C: Pass 2 forward/cyclic FK resolution for any reference whose target table restored later
        for (const patch of DEFERRED_FORWARD_FK_PATCHES) {
          const targetMap = idMap.get(patch.targetTable);
          const selfMap = idMap.get(patch.table);
          if (!targetMap || !selfMap || !tableExists(db, patch.table)) continue;
          const updStmt = db.prepare(`UPDATE "${patch.table}" SET "${patch.col}" = ? WHERE id = ?`);
          for (const [, localRowId] of selfMap.entries()) {
            const cur = db
              .prepare(`SELECT "${patch.col}" as fkVal FROM "${patch.table}" WHERE id = ?`)
              .get(localRowId) as { fkVal: number | null } | undefined;
            if (cur?.fkVal && targetMap.has(Number(cur.fkVal))) {
              const newFk = targetMap.get(Number(cur.fkVal))!;
              if (newFk !== Number(cur.fkVal)) {
                updStmt.run(newFk, localRowId);
              }
            }
          }
        }

        // Remap polymorphic journal_entries.reference_id where applicable
        if (tableExists(db, 'journal_entries') && idMap.has('journal_entries')) {
          const refTypeTableMap: Record<string, string> = {
            SALE: 'sales',
            SALE_RETURN: 'sale_returns',
            PURCHASE: 'purchases',
            PURCHASE_RETURN: 'purchase_returns',
            VOUCHER: 'cash_book_vouchers',
            CASH_BOOK: 'cash_book_vouchers',
            ACCOUNTING_VOUCHER: 'accounting_vouchers',
            PAYMENT_VOUCHER: 'payment_vouchers',
            STOCK_ADJUSTMENT: 'stock_adjustments',
          };
          const jeMap = idMap.get('journal_entries')!;
          const updJeRef = db.prepare('UPDATE journal_entries SET reference_id = ? WHERE id = ?');
          for (const [, localJeId] of jeMap.entries()) {
            const jeRow = db
              .prepare('SELECT reference_type, reference_id FROM journal_entries WHERE id = ?')
              .get(localJeId) as { reference_type?: string; reference_id?: number } | undefined;
            const targetTbl = jeRow?.reference_type
              ? refTypeTableMap[String(jeRow.reference_type).toUpperCase()]
              : undefined;
            if (targetTbl && jeRow?.reference_id) {
              const newRef = idMap.get(targetTbl)?.get(Number(jeRow.reference_id));
              if (newRef && newRef !== Number(jeRow.reference_id)) {
                updJeRef.run(newRef, localJeId);
              }
            }
          }
        }

        // Step D: Recalculate all affected account balances to maintain exact financial integrity
        if (tableExists(db, 'accounts') && tableExists(db, 'journal_entry_lines')) {
          const accountsWithJournalLines = db
            .prepare('SELECT DISTINCT account_id as id FROM journal_entry_lines WHERE account_id IS NOT NULL')
            .all() as Array<{ id: number }>;
          for (const acc of accountsWithJournalLines) {
            if (Number(acc.id) > 0) touchedAccountIds.add(Number(acc.id));
          }
          for (const accId of touchedAccountIds) {
            recalculateAccountBalance(accId);
          }
        }
      });

      runAtomicMerge();
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    const restoredSyncSessionId =
      params.batches.find((b) => typeof b?.syncSessionId === 'string' && b.syncSessionId.trim())
        ?.syncSessionId || undefined;

    checkpointDatabaseWal();
    const summaryAfterRestore = getLocalBusinessDataSummary();
    const verificationPassed = summaryAfterRestore.ledgerBalanced;

    const parts = [
      `Merged ${insertedCount} new`,
      `${updatedCount} updated`,
      ...(deletedByTombstoneCount > 0 ? [`${deletedByTombstoneCount} tombstone-deleted`] : []),
      `${skippedDuplicateOrNewerLocalCount} unchanged/newer local`,
      ...(skippedTombstonedCount > 0 ? [`${skippedTombstonedCount} skipped by tombstone`] : []),
    ];
    const conflictNotice =
      conflictsDetected > 0
        ? ` ${conflictsDetected} conflict(s) preserved safely in Sync Conflicts without deleting either version.`
        : '';
    const message = `Firebase merge complete (${parts.join(', ')}) across ${tablesProcessed} table(s).${conflictNotice} Pre-restore backup: ${preRestoreBackup.filename}.`;

    if (!params.skipHistoryLog) {
      recordFirebaseSyncResult({
        operation: 'restore',
        status: 'Successful',
        recordCount: insertedCount + updatedCount + deletedByTombstoneCount,
        batchCount: params.batches.length,
        downloadedCount: insertedCount,
        updatedCount,
        deletedCount: deletedByTombstoneCount,
        conflictCount: conflictsDetected,
        syncSessionId: restoredSyncSessionId,
        operator: params.initiatedBy || 'Super Admin',
        message,
      });
    }

    return {
      success: true,
      preRestoreBackup,
      insertedCount,
      updatedCount,
      deletedByTombstoneCount,
      conflictsDetected,
      skippedDuplicateOrNewerLocalCount,
      skippedTombstonedCount,
      tablesProcessed,
      verificationPassed,
      summaryAfterRestore,
      message,
    };
  } finally {
    if (!reusingCallerLock) {
      releaseFirebaseSyncLock(lock.lockId);
    }
  }
}
