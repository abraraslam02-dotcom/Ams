import { getPakistanDateISO, parseUtcTimestamp } from '../utils/pakistanTime.ts';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDatabase } from '../db/connection.ts';
import { recalculateAccountBalance, POSTED_INVOICE_JE_FILTER_SQL } from './accounts.ts';
import { round2, parsePacking } from './purchases.ts';
import {
  cleanupSaleJournalEntries,
  isHeldOrDraftStatus,
  normalizeInvoiceStatus,
} from '../services/ledgerIntegrityService.ts';
import { triggerPreChangeBackupIfEnabled, logSystemError } from '../services/backupService.ts';
import {
  peekNextInvoiceNumber,
  allocateNextInvoiceNumber,
  bindInvoiceNumberRecordId,
  isTemporaryOrHeldInvoiceNumber,
  generateTemporaryHeldInvoiceNumber,
  registerImportedInvoiceNumber,
  normalizeInvoiceDateKey,
} from '../services/invoiceSequenceService.ts';
import {
  previewFIFOAllocation,
  evaluateLineOfferAndPartyDiscount,
  recordBatchStockMovement,
} from '../services/fifoAndOfferEngine.ts';
import { getEnrichedVariants, type EnrichedVariantRecord } from '../services/itemVariantService.ts';
import { assertPeriodOpen } from '../utils/periodLock.ts';
import {
  calculateLineTax,
  calculateSequentialLineDiscount,
  clampDiscountPercent,
  resolveItemTaxConfig,
  resolveLineSequentialDiscounts,
  type ItemTaxType,
} from '../utils/taxCalculation.ts';
import {
  getCloudSyncResponseMeta,
  getPendingCloudClientTxIds,
  recordCloudMutationCommittedInRoute,
  type CloudSyncResponseMeta,
} from '../services/cloudPersistenceService.ts';

function resolveSaleRowSyncStatus(
  row: Record<string, unknown>,
  cloudSync: CloudSyncResponseMeta,
  pendingTxIds: Set<string>
): CloudSyncResponseMeta['status'] {
  if (cloudSync.offlineMode) return 'local_saved';
  const txId = String(row.client_request_id || row.client_tx_id || '').trim();
  const nonSyncedStatus: CloudSyncResponseMeta['status'] =
    cloudSync.status === 'sync_error' ? 'sync_error' : 'pending_sync';
  if (txId && pendingTxIds.has(txId)) return nonSyncedStatus;
  if (cloudSync.cloudConfirmed) return 'synced';
  if (cloudSync.lastSyncAt) {
    const syncMs = parseUtcTimestamp(cloudSync.lastSyncAt)?.getTime() || 0;
    const rowMs = parseUtcTimestamp((row.updated_at || row.created_at) as string | null)?.getTime() || 0;
    if (syncMs > 0 && rowMs > 0 && rowMs <= syncMs) {
      return 'synced';
    }
    return nonSyncedStatus;
  }
  return nonSyncedStatus;
}

export const salesRouter = Router();

const SYSTEM_ACCOUNT_DEFINITIONS: Record<
  string,
  { name: string; mainGroup: string; subGroup: string; balType: 'Debit' | 'Credit'; notes: string }
> = {
  'CUS-1001': {
    name: 'Walk-in Cash Customer',
    mainGroup: 'PARTY ACCOUNTS',
    subGroup: 'Customer',
    balType: 'Debit',
    notes: 'Default counter retail walk-in customer account',
  },
  'FIN-1010': {
    name: 'Cash in Hand (Main Counter)',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Cash in Hand',
    balType: 'Debit',
    notes: 'Default counter cash account',
  },
  'FIN-1021': {
    name: 'Main Bank Account (HBL)',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Bank Account',
    balType: 'Debit',
    notes: 'Default bank account',
  },
  'INV-1030': {
    name: 'Medicine Inventory Asset',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Assets',
    balType: 'Debit',
    notes: 'Inventory asset valuation account',
  },
  'INC-4010': {
    name: 'Medicine Sales Revenue',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Sales Income',
    balType: 'Credit',
    notes: 'Primary medicine sales revenue account',
  },
  'INC-4020': {
    name: 'Purchase Discount Received',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Other Income',
    balType: 'Credit',
    notes: 'Discounts received on supplier purchases',
  },
  'SAL-4015': {
    name: 'Medicine Sales Returns Account',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Sales Income',
    balType: 'Debit',
    notes: 'Contra-revenue account for confirmed customer sale returns',
  },
  'PUR-5001': {
    name: 'Medicine Purchases Account',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Purchase Account',
    balType: 'Debit',
    notes: 'Primary medicine purchases account',
  },
  'PUR-5002': {
    name: 'Medicine Purchase Returns Account',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Purchase Account',
    balType: 'Credit',
    notes: 'Contra-purchase account for supplier purchase returns',
  },
  'EXP-5005': {
    name: 'Cost of Goods Sold (COGS)',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Cost of Goods Sold',
    balType: 'Debit',
    notes: 'Cost of goods sold account',
  },
  'DIS-5015': {
    name: 'Sales Discount Allowed',
    mainGroup: 'INCOME & EXPENSE ACCOUNTS',
    subGroup: 'Other Expenses',
    balType: 'Debit',
    notes: 'Account for item & invoice discounts allowed on sales',
  },
  'TAX-1040': {
    name: 'Advance Tax Paid on Purchases (u/s 236H)',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Assets',
    balType: 'Debit',
    notes: 'Asset account for Advance Tax paid on purchases',
  },
  'TAX-1045': {
    name: 'Input GST Receivable',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Assets',
    balType: 'Debit',
    notes: 'Asset account for Input GST paid on purchases',
  },
  'TAX-2040': {
    name: 'Advance Tax Collected on Sales (u/s 236G/H)',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Liabilities',
    balType: 'Credit',
    notes: 'Liability account for Advance Tax collected on applicable sales',
  },
  'TAX-2045': {
    name: 'GST / Output Sales Tax Payable',
    mainGroup: 'FINANCIAL ACCOUNTS',
    subGroup: 'Liabilities',
    balType: 'Credit',
    notes: 'Liability account for GST / Output Tax collected on sales',
  },
};

function getSystemAccountId(accountCode: string): number {
  const db = getDatabase();
  const row = db
    .prepare('SELECT id FROM accounts WHERE account_code = ?')
    .get(accountCode) as { id: number } | undefined;
  if (row) {
    return row.id;
  }
  const def = SYSTEM_ACCOUNT_DEFINITIONS[accountCode];
  if (def) {
    const res = db
      .prepare(`
        INSERT INTO accounts (
          account_code, account_name, main_group, account_group, account_type,
          opening_balance, opening_balance_type, current_balance, current_balance_type,
          filer_status, status, is_system_account, notes
        ) VALUES (?, ?, ?, ?, ?, 0.0, ?, 0.0, ?, 'Filer', 'Active', 1, ?)
      `)
      .run(
        accountCode,
        def.name,
        def.mainGroup,
        def.subGroup,
        def.subGroup,
        def.balType,
        def.balType,
        def.notes
      );
    return Number(res.lastInsertRowid);
  }
  throw new Error(`Required Chart of Accounts head "${accountCode}" is missing.`);
}

function computeBatchStatus(packQty: number, expiryDate: string, minStock: number = 0): string {
  if (packQty <= 0) return 'out_of_stock';
  const today = getPakistanDateISO();
  if (expiryDate && expiryDate < today) return 'expired';
  if (minStock > 0 && packQty <= minStock) return 'low_stock';
  return 'in_stock';
}

interface WeightedAvgCostEntry {
  totalNetPurchaseAmount: number;
  totalReceivedPacks: number;
  weightedAvgPackCost: number | null;
}

function round6(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000000) / 1000000;
}

/**
 * Computes Weighted Average Net Purchase Cost per Pack (Sprice) across all completed purchases
 * for the given item IDs (keyed by `${item_id}:${variant_key}`):
 *   Final Net Purchase Cost = Total Net Purchase Amount / Total Received Quantity (Purchased + Bonus)
 * Uses purchase_items.taxable_amount (net after line & prorated invoice discounts),
 * adjusted proportionally for any returned_quantity.
 */
function computeWeightedAvgPurchaseCosts(
  db: ReturnType<typeof getDatabase>,
  itemIds: number[]
): Map<string, WeightedAvgCostEntry> {
  const result = new Map<string, WeightedAvgCostEntry>();
  const uniqueIds = Array.from(new Set(itemIds.filter((id) => Number.isFinite(id) && id > 0)));
  if (uniqueIds.length === 0) return result;

  const accum = new Map<string, { netAmount: number; receivedPacks: number }>();

  const processRows = (rows: Array<Record<string, unknown>>) => {
    for (const r of rows) {
      const iId = Number(r.item_id || 0);
      if (iId <= 0) continue;
      const vKey = Number(r.variant_id || 0);
      const unitsPerPack = Math.max(1, Number(r.units_per_pack || 1));
      const qty = Number(r.quantity || 0);
      const bonusQty = Number(r.bonus_quantity || 0);
      const looseQty = Number(r.loose_quantity || 0);
      const returnedQty = Math.max(0, Number(r.returned_quantity || 0));

      const rawTaxable =
        r.taxable_amount !== null && r.taxable_amount !== undefined
          ? Number(r.taxable_amount)
          : Number(r.gross_amount || 0) - Number(r.discount_amount || 0);

      let lineReceivedPacks = 0;
      let lineNetAmount = 0;

      if (qty < 0 || looseQty < 0) {
        lineReceivedPacks = qty + looseQty / unitsPerPack;
        lineNetAmount = rawTaxable;
      } else {
        const billedPacks = qty + looseQty / unitsPerPack;
        const effectiveReturned = Math.min(billedPacks, returnedQty);
        const remainingBilled = Math.max(0, billedPacks - effectiveReturned);
        lineReceivedPacks = remainingBilled + Math.max(0, bonusQty);
        if (effectiveReturned > 0 && billedPacks > 0) {
          lineNetAmount = rawTaxable * (remainingBilled / billedPacks);
        } else {
          lineNetAmount = rawTaxable;
        }
      }

      if (lineReceivedPacks === 0 && lineNetAmount === 0) continue;

      const key = `${iId}:${vKey}`;
      const cur = accum.get(key) || { netAmount: 0, receivedPacks: 0 };
      cur.netAmount += lineNetAmount;
      cur.receivedPacks += lineReceivedPacks;
      accum.set(key, cur);
    }
  };

  const baseSelect = `
    SELECT
      pi.item_id,
      COALESCE(pi.variant_id, 0) as variant_id,
      COALESCE(pi.units_per_pack, 1) as units_per_pack,
      COALESCE(pi.quantity, 0) as quantity,
      COALESCE(pi.bonus_quantity, 0) as bonus_quantity,
      COALESCE(pi.loose_quantity, 0) as loose_quantity,
      COALESCE(pi.returned_quantity, 0) as returned_quantity,
      pi.gross_amount,
      pi.discount_amount,
      pi.taxable_amount
    FROM purchase_items pi
    INNER JOIN purchases p ON p.id = pi.purchase_id
    WHERE LOWER(TRIM(COALESCE(p.status, 'completed'))) IN ('completed', 'posted')
  `;

  if (uniqueIds.length > 400) {
    const idSet = new Set(uniqueIds);
    const allRows = db.prepare(baseSelect).all() as Array<Record<string, unknown>>;
    processRows(allRows.filter((r) => idSet.has(Number(r.item_id || 0))));
  } else {
    const placeholders = uniqueIds.map(() => '?').join(',');
    const rows = db
      .prepare(`${baseSelect} AND pi.item_id IN (${placeholders})`)
      .all(...uniqueIds) as Array<Record<string, unknown>>;
    processRows(rows);
  }

  for (const [key, val] of accum.entries()) {
    const valid = val.receivedPacks > 0 && val.netAmount > 0;
    result.set(key, {
      totalNetPurchaseAmount: round6(val.netAmount),
      totalReceivedPacks: round6(val.receivedPacks),
      weightedAvgPackCost: valid ? round6(val.netAmount / val.receivedPacks) : null,
    });
  }

  return result;
}

function resolveApplicablePackCost(
  weightedAvgPackCost: number | null | undefined,
  itemRegistrationPprice: number | null | undefined
): {
  packCost: number;
  hasValidCost: boolean;
  costSource: 'weighted_avg_purchase' | 'item_pprice' | 'none';
} {
  const wac = Number(weightedAvgPackCost || 0);
  if (Number.isFinite(wac) && wac > 0) {
    return { packCost: round6(wac), hasValidCost: true, costSource: 'weighted_avg_purchase' };
  }
  const pprice = Number(itemRegistrationPprice || 0);
  if (Number.isFinite(pprice) && pprice > 0) {
    return { packCost: round6(pprice), hasValidCost: true, costSource: 'item_pprice' };
  }
  return { packCost: 0, hasValidCost: false, costSource: 'none' };
}

function getNextSalesInvoiceNumber(dateStr?: string): string {
  return peekNextInvoiceNumber('SALE', dateStr);
}

function getNextSaleReturnNumber(): string {
  const db = getDatabase();
  const row = db
    .prepare("SELECT return_number FROM sale_returns WHERE return_number LIKE 'SRN-2026-%' ORDER BY id DESC LIMIT 1")
    .get() as { return_number: string } | undefined;
  let seq = 1;
  if (row?.return_number) {
    const match = row.return_number.match(/(\d+)$/);
    if (match) seq = parseInt(match[1], 10) + 1;
  }
  while (
    db.prepare('SELECT id FROM sale_returns WHERE return_number = ?').get(`SRN-2026-${String(seq).padStart(4, '0')}`)
  ) {
    seq++;
  }
  return `SRN-2026-${String(seq).padStart(4, '0')}`;
}

function getNextVoucherNumber(): string {
  const db = getDatabase();
  const row = db
    .prepare("SELECT voucher_number FROM payment_vouchers WHERE voucher_number LIKE 'VCH-2026-%' ORDER BY id DESC LIMIT 1")
    .get() as { voucher_number: string } | undefined;
  let seq = 1;
  if (row?.voucher_number) {
    const match = row.voucher_number.match(/(\d+)$/);
    if (match) seq = parseInt(match[1], 10) + 1;
  }
  while (
    db.prepare('SELECT id FROM payment_vouchers WHERE voucher_number = ?').get(`VCH-2026-${String(seq).padStart(4, '0')}`)
  ) {
    seq++;
  }
  return `VCH-2026-${String(seq).padStart(4, '0')}`;
}

function getNextJournalNumber(prefix: string): string {
  const db = getDatabase();
  const countRow = db.prepare('SELECT COUNT(*) as cnt FROM journal_entries').get() as { cnt: number };
  let seq = (countRow?.cnt || 0) + 1;
  while (
    db
      .prepare('SELECT id FROM journal_entries WHERE entry_number = ?')
      .get(`${prefix}-2026-${String(seq).padStart(4, '0')}`)
  ) {
    seq++;
  }
  return `${prefix}-2026-${String(seq).padStart(4, '0')}`;
}

/**
 * Helper to revert inventory & journal entries when an existing 'completed' sale is updated or cancelled
 */
function revertCompletedSaleEffects(saleId: number) {
  const db = getDatabase();
  const existingSale = db
    .prepare('SELECT * FROM sales WHERE id = ?')
    .get(saleId) as Record<string, unknown> | undefined;

  if (!existingSale) return;

  const existingStatus = normalizeInvoiceStatus(existingSale.status, 'held');
  if (existingStatus !== 'completed') {
    // Held/draft/cancelled sales must never affect stock, but always sweep any stray JEs defensively
    cleanupSaleJournalEntries(saleId);
    return;
  }

  const existingItems = db
    .prepare('SELECT * FROM sale_items WHERE sale_id = ?')
    .all(saleId) as Array<Record<string, unknown>>;

  const stockAlreadyManagedBySupply = Number(existingSale.stock_deducted_at_dispatch || 0) === 1;

  for (const line of existingItems) {
    if (stockAlreadyManagedBySupply) break;
    const itemId = Number(line.item_id);
    const batchNumber = String(line.batch_number);
    const totalUnitsSold = Number(line.total_units || 0);
    const parsed = parsePacking(String(line.packing || '1x1'));
    const lineVariantKey = line.variant_id ? Number(line.variant_id) : 0;

    const itemRow = db
      .prepare('SELECT minimum_stock FROM items WHERE id = ?')
      .get(itemId) as { minimum_stock: number } | undefined;
    const minStock = Number(itemRow?.minimum_stock || 0);

    // Check if dedicated FIFO / Return batch slices were recorded during completion
    let parsedSlices: Array<Record<string, unknown>> = [];
    if (line.fifo_batches_json) {
      try {
        const rawJson = JSON.parse(String(line.fifo_batches_json));
        if (
          Array.isArray(rawJson) &&
          rawJson.length > 0 &&
          rawJson.every((s) => s && typeof s === 'object' && 'remaining_after_packs' in s)
        ) {
          parsedSlices = rawJson as Array<Record<string, unknown>>;
        }
      } catch {
        parsedSlices = [];
      }
    }

    if (parsedSlices.length > 0) {
      for (const slice of parsedSlices) {
        const sliceInvId = Number(slice.inventory_id || 0);
        const sliceBatchNo = String(slice.batch_number || batchNumber);
        const sliceUnits = Number(slice.allocated_units || 0);
        if (sliceUnits === 0) continue;

        let inv = sliceInvId
          ? (db.prepare('SELECT * FROM inventory WHERE id = ?').get(sliceInvId) as
              | Record<string, unknown>
              | undefined)
          : undefined;
        if (!inv) {
          inv = db
            .prepare(
              'SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?'
            )
            .get(itemId, lineVariantKey, sliceBatchNo) as Record<string, unknown> | undefined;
        }
        if (inv) {
          const packSoldEquivalent = round2(sliceUnits / parsed.unitsPerPack);
          const soldDelta =
            slice.sold_qty_delta !== undefined ? Number(slice.sold_qty_delta) : packSoldEquivalent;
          const dispDelta =
            slice.dispatched_qty_delta !== undefined
              ? Number(slice.dispatched_qty_delta)
              : packSoldEquivalent;
          const newSoldQty = round2(Math.max(0, Number(inv.sold_qty || 0) - soldDelta));
          const newDispatchedQty = round2(
            Math.max(0, Number(inv.dispatched_pack_qty || 0) - dispDelta)
          );
          const newTotalUnits = round2(Number(inv.total_stock_units || 0) + sliceUnits);
          const newPackQty = round2(newTotalUnits / parsed.unitsPerPack);
          const newStripQty = round2(newPackQty * parsed.stripsPerBox);
          const newLooseQty = round2(newTotalUnits % parsed.unitsPerPack);
          const status = computeBatchStatus(
            newPackQty,
            String(inv.expiry_date || ''),
            minStock
          );

          db.prepare(`
            UPDATE inventory
            SET sold_qty = ?,
                dispatched_pack_qty = ?,
                current_pack_qty = ?,
                current_strip_qty = ?,
                current_loose_qty = ?,
                total_stock_units = ?,
                status = ?,
                batch_status = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(
            newSoldQty,
            newDispatchedQty,
            newPackQty,
            newStripQty,
            newLooseQty,
            newTotalUnits,
            status,
            newPackQty <= 0 ? 'Out of Stock' : 'Active',
            Number(inv.id)
          );
        }
      }
      continue;
    }

    const packSoldEquivalent = round2(totalUnitsSold / parsed.unitsPerPack);

    let inv = line.inventory_id
      ? (db.prepare('SELECT * FROM inventory WHERE id = ?').get(Number(line.inventory_id)) as
          | Record<string, unknown>
          | undefined)
      : undefined;
    if (!inv) {
      inv = db
        .prepare('SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?')
        .get(itemId, lineVariantKey, batchNumber) as Record<string, unknown> | undefined;
    }

    if (inv) {
      const newSoldQty = round2(Math.max(0, Number(inv.sold_qty || 0) - packSoldEquivalent));
      const newDispatchedQty = round2(
        Math.max(0, Number(inv.dispatched_pack_qty || 0) - packSoldEquivalent)
      );
      const newTotalUnits = round2(Number(inv.total_stock_units || 0) + totalUnitsSold);
      const newPackQty = round2(newTotalUnits / parsed.unitsPerPack);
      const newStripQty = round2(newPackQty * parsed.stripsPerBox);
      const newLooseQty = round2(newTotalUnits % parsed.unitsPerPack);

      const status = computeBatchStatus(
        newPackQty,
        String(inv.expiry_date || ''),
        minStock
      );

      db.prepare(`
        UPDATE inventory
        SET sold_qty = ?,
            dispatched_pack_qty = ?,
            current_pack_qty = ?,
            current_strip_qty = ?,
            current_loose_qty = ?,
            total_stock_units = ?,
            status = ?,
            batch_status = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        newSoldQty,
        newDispatchedQty,
        newPackQty,
        newStripQty,
        newLooseQty,
        newTotalUnits,
        status,
        newPackQty <= 0 ? 'Out of Stock' : 'Active',
        Number(inv.id)
      );
    }
  }

  // Remove previous batch stock movement logs recorded for this sale invoice before re-applying or cancelling
  db.prepare(
    "DELETE FROM batch_stock_movements WHERE reference_type = 'SALE_INVOICE' AND reference_id = ?"
  ).run(saleId);

  // Delete all linked journal entries for this sale (by stored IDs AND by reference_type IN ('SALE','SALES') & reference_id=saleId)
  // so editing or cancelling an invoice reverses 100% of its accounting effect and never creates duplicate ledger entries.
  cleanupSaleJournalEntries(saleId);
}

/**
 * GET /api/sales/next-numbers
 */
salesRouter.get('/next-numbers', (req: Request, res: Response) => {
  try {
    const dateParam = req.query.date ? String(req.query.date) : undefined;
    res.json({
      success: true,
      nextInvoiceNumber: getNextSalesInvoiceNumber(dateParam),
      nextReturnNumber: getNextSaleReturnNumber(),
      nextVoucherNumber: getNextVoucherNumber(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/fast-search
 * Ultra-fast indexed item & batch search by Item Code, Barcode, Item Name, Company Name, Generic Name
 */
salesRouter.get('/fast-search', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const q = String(req.query.q || '').trim();
    const limit = Math.min(20000, Math.max(5, Number(req.query.limit || 50)));

    let sql = `
      SELECT *
      FROM items
      WHERE LOWER(COALESCE(status, 'Active')) = 'active'
    `;
    const params: Array<string | number> = [];

    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean);
      for (const tok of tokens) {
        const likeTok = `%${tok}%`;
        sql += `
          AND (
            item_code LIKE ?
            OR barcode LIKE ?
            OR item_name LIKE ?
            OR company_name LIKE ?
            OR generic_name LIKE ?
            OR category LIKE ?
            OR packing LIKE ?
            OR id IN (
              SELECT parent_item_id FROM item_variants
              WHERE LOWER(COALESCE(status, 'Active')) = 'active'
                AND (
                  variant_code LIKE ?
                  OR variant_name LIKE ?
                  OR colour LIKE ?
                  OR flavour LIKE ?
                  OR variant_type LIKE ?
                  OR barcode LIKE ?
                )
            )
            OR id IN (
              SELECT item_id FROM item_variant_barcodes
              WHERE barcode LIKE ?
            )
          )
        `;
        params.push(
          likeTok, likeTok, likeTok, likeTok, likeTok, likeTok, likeTok,
          likeTok, likeTok, likeTok, likeTok, likeTok, likeTok,
          likeTok
        );
      }

      const exactTerm = q;
      const prefixTerm = `${q}%`;
      sql += `
        ORDER BY
          CASE
            WHEN LOWER(item_code) = LOWER(?) THEN 0
            WHEN LOWER(barcode) = LOWER(?) THEN 1
            WHEN id IN (SELECT parent_item_id FROM item_variants WHERE LOWER(barcode) = LOWER(?) OR LOWER(variant_code) = LOWER(?)) THEN 1
            WHEN id IN (SELECT item_id FROM item_variant_barcodes WHERE LOWER(barcode) = LOWER(?)) THEN 1
            WHEN LOWER(item_name) = LOWER(?) THEN 2
            WHEN LOWER(item_code) LIKE LOWER(?) THEN 3
            WHEN LOWER(item_name) LIKE LOWER(?) THEN 4
            ELSE 5
          END,
          item_name ASC
        LIMIT ?
      `;
      params.push(exactTerm, exactTerm, exactTerm, exactTerm, exactTerm, exactTerm, prefixTerm, prefixTerm, limit);
    } else {
      sql += ` ORDER BY item_name ASC LIMIT ?`;
      params.push(limit);
    }

    const items = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

    // Fetch all batches and active variants for matched items
    const itemIds = items.map((i) => Number(i.id));
    const batchesByItem = new Map<number, Array<Record<string, unknown>>>();
    const batchesByVariantKey = new Map<string, Array<Record<string, unknown>>>();
    const variantsByParent = new Map<number, EnrichedVariantRecord[]>();

    if (itemIds.length > 0) {
      const placeholders = itemIds.map(() => '?').join(',');
      const batchRows = db
        .prepare(`
          SELECT *
          FROM inventory
          WHERE item_id IN (${placeholders})
          ORDER BY
            CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
            expiry_date ASC,
            id ASC
        `)
        .all(...itemIds) as Array<Record<string, unknown>>;

      for (const b of batchRows) {
        const iId = Number(b.item_id);
        const vKey = Number(b.variant_id || 0);
        if (!batchesByItem.has(iId)) batchesByItem.set(iId, []);
        batchesByItem.get(iId)!.push(b);

        const vk = `${iId}:${vKey}`;
        if (!batchesByVariantKey.has(vk)) batchesByVariantKey.set(vk, []);
        batchesByVariantKey.get(vk)!.push(b);
      }

      const activeVariants = getEnrichedVariants({ parentItemIds: itemIds, includeInactive: false });
      for (const v of activeVariants) {
        const pid = Number(v.parent_item_id);
        if (!variantsByParent.has(pid)) variantsByParent.set(pid, []);
        variantsByParent.get(pid)!.push(v);
      }
    }

    const weightedAvgCostMap = computeWeightedAvgPurchaseCosts(db, itemIds);

    const mapBatchRow = (b: Record<string, unknown>, unitsPerPack: number, retailFallback: number, purchaseFallback: number) => ({
      id: Number(b.id),
      variant_id: b.variant_id ? Number(b.variant_id) : null,
      batch_number: String(b.batch_number),
      manufacturing_date: String(b.manufacturing_date || ''),
      expiry_date: String(b.expiry_date || ''),
      current_pack_qty: round2(b.current_pack_qty),
      current_strip_qty: round2(b.current_strip_qty),
      current_loose_qty: round2(b.current_loose_qty),
      total_stock_units: round2(b.total_stock_units),
      units_per_pack: Number(b.units_per_pack || unitsPerPack),
      mrp_per_pack: round2(b.pack_retail || b.retail_price || retailFallback),
      purchase_price_per_pack: round2(b.pack_cost || purchaseFallback),
      status: String(b.status || 'in_stock'),
    });

    const enriched = items.map((item) => {
      const itemId = Number(item.id);
      const parsed = parsePacking(String(item.packing || '1x1'), item);
      const itemVars = variantsByParent.get(itemId) || [];
      const hasVariants = Number(item.has_variants || 0) === 1;
      const itemLevelBatches = batchesByVariantKey.get(`${itemId}:0`) || [];
      const allItemBatches = batchesByItem.get(itemId) || [];

      const totalStockUnits = hasVariants && itemVars.length > 0
        ? itemVars.reduce((sum, v) => {
            const vb = batchesByVariantKey.get(`${itemId}:${v.id}`) || [];
            return sum + vb.reduce((s2, b) => s2 + Number(b.total_stock_units || 0), 0);
          }, 0)
        : allItemBatches.reduce((sum, b) => sum + Number(b.total_stock_units || 0), 0);

      const totalStockPacks = round2(totalStockUnits / parsed.unitsPerPack);
      const retailPrice = round2(item.retail_price);
      const wholesalePrice = round2(Number(item.wholesale_price || item.trade_price || item.retail_price));
      const purchasePrice = round2(item.purchase_price);
      const itemWacEntry = weightedAvgCostMap.get(`${itemId}:0`);
      const itemResolvedCost = resolveApplicablePackCost(itemWacEntry?.weightedAvgPackCost ?? null, purchasePrice);
      const itemMasterLooseRate =
        Number(item.loose_rate || 0) > 0
          ? round2(item.loose_rate)
          : round2(retailPrice / parsed.unitsPerPack);

      const defaultSourceBatches = hasVariants ? allItemBatches : itemLevelBatches.length > 0 ? itemLevelBatches : allItemBatches;
      const defaultBatch = defaultSourceBatches[0] || null;

      const enrichedVariants = itemVars.map((v) => {
        const vParsed = parsePacking(
          String(v.effective_packing || item.packing || '1x1'),
          v.packing ? null : item
        );
        const vBatches = batchesByVariantKey.get(`${itemId}:${v.id}`) || [];
        const vTotalUnits = vBatches.reduce((sum, b) => sum + Number(b.total_stock_units || 0), 0);
        const vTotalPacks = round2(vTotalUnits / vParsed.unitsPerPack);
        const vDef = vBatches[0] || null;
        const vWacEntry = weightedAvgCostMap.get(`${itemId}:${v.id}`) || itemWacEntry;
        const vResolvedCost = resolveApplicablePackCost(
          vWacEntry?.weightedAvgPackCost ?? null,
          Number(v.effective_purchase_price ?? purchasePrice ?? 0)
        );

        return {
          ...v,
          strips_per_box: vParsed.stripsPerBox,
          units_per_strip: vParsed.unitsPerStrip,
          tablets_per_strip: vParsed.tabletsPerStrip,
          units_per_pack: vParsed.unitsPerPack,
          weighted_avg_pack_cost: vWacEntry?.weightedAvgPackCost ?? null,
          applicable_pack_cost: vResolvedCost.hasValidCost ? vResolvedCost.packCost : null,
          has_valid_cost: vResolvedCost.hasValidCost,
          cost_source: vResolvedCost.costSource,
          total_available_units: round2(vTotalUnits),
          total_available_packs: vTotalPacks,
          batch_number: vDef ? String(vDef.batch_number || '') : '',
          expiry_date: vDef ? String(vDef.expiry_date || '') : '',
          default_batch: vDef
            ? {
                inventory_id: Number(vDef.id),
                batch_number: String(vDef.batch_number),
                expiry_date: String(vDef.expiry_date),
                available_packs: round2(vDef.current_pack_qty),
                available_units: round2(vDef.total_stock_units),
              }
            : {
                inventory_id: null,
                batch_number: `BATCH-${String(v.variant_code || itemId)}-01`,
                expiry_date: '2028-12-31',
                available_packs: 0,
                available_units: 0,
              },
          batches: vBatches.map((b) =>
            mapBatchRow(b, vParsed.unitsPerPack, v.effective_retail_price, v.effective_purchase_price)
          ),
        };
      });

      const itemTaxCfg = resolveItemTaxConfig(item as Record<string, any>);
      return {
        ...item,
        tax_type: itemTaxCfg.tax_type,
        tax_value: itemTaxCfg.tax_value,
        tax_percent: itemTaxCfg.tax_percent,
        has_variants: hasVariants ? 1 : 0,
        active_variant_count: enrichedVariants.length,
        variants: enrichedVariants,
        carton: parsed.carton,
        boxes_per_carton: parsed.boxesPerCarton,
        strips_per_box: parsed.stripsPerBox,
        tablets_per_strip: parsed.tabletsPerStrip,
        units_per_strip: parsed.unitsPerStrip,
        units_per_pack: parsed.unitsPerPack,
        purchase_unit: parsed.purchaseUnit,
        loose_rate: itemMasterLooseRate,
        retail_loose_rate: itemMasterLooseRate,
        wholesale_loose_rate: round2(wholesalePrice / parsed.unitsPerPack),
        weighted_avg_pack_cost: itemWacEntry?.weightedAvgPackCost ?? null,
        applicable_pack_cost: itemResolvedCost.hasValidCost ? itemResolvedCost.packCost : null,
        has_valid_cost: itemResolvedCost.hasValidCost,
        cost_source: itemResolvedCost.costSource,
        cost_price_per_unit: itemResolvedCost.hasValidCost
          ? round6(itemResolvedCost.packCost / parsed.unitsPerPack)
          : 0,
        total_available_units: round2(totalStockUnits),
        total_available_packs: totalStockPacks,
        batch_number: defaultBatch ? String(defaultBatch.batch_number || '') : '',
        expiry_date: defaultBatch ? String(defaultBatch.expiry_date || '') : '',
        default_batch: defaultBatch
          ? {
              inventory_id: Number(defaultBatch.id),
              batch_number: String(defaultBatch.batch_number),
              expiry_date: String(defaultBatch.expiry_date),
              available_packs: round2(defaultBatch.current_pack_qty),
              available_units: round2(defaultBatch.total_stock_units),
            }
          : {
              inventory_id: null,
              batch_number: `BATCH-${String(item.item_code || itemId)}-01`,
              expiry_date: '2028-12-31',
              available_packs: 0,
              available_units: 0,
            },
        batches: defaultSourceBatches.map((b) => mapBatchRow(b, parsed.unitsPerPack, retailPrice, purchasePrice)),
      };
    });

    res.json({
      success: true,
      count: enriched.length,
      data: enriched,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales
 * Fetch Sales Register or Held/Draft Invoices with filters & pagination
 */
salesRouter.get('/', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const {
      q,
      customerId,
      paymentMode,
      invoiceType,
      status,
      salesman,
      salesmanId,
      deliverymanId,
      deliveryStatus,
      startDate,
      endDate,
      page = '1',
      pageSize = '50',
    } = req.query;

    let whereSql = ' WHERE 1=1 ';
    const params: Array<string | number> = [];

    if (status && String(status).trim().toLowerCase() !== 'all') {
      const normStatus = String(status).trim().toLowerCase();
      if (normStatus === 'held_or_draft') {
        whereSql += " AND LOWER(TRIM(COALESCE(s.status, ''))) IN ('draft', 'held', 'on_hold', 'on hold', 'hold') ";
      } else if (['held', 'on_hold', 'on hold', 'hold'].includes(normStatus)) {
        whereSql += " AND LOWER(TRIM(COALESCE(s.status, ''))) IN ('held', 'on_hold', 'on hold', 'hold') ";
      } else if (normStatus === 'register') {
        whereSql += " AND LOWER(TRIM(COALESCE(s.status, ''))) IN ('completed', 'posted', 'cancelled') ";
      } else {
        whereSql += " AND LOWER(TRIM(COALESCE(s.status, ''))) = ? ";
        params.push(normStatus);
      }
    }

    if (customerId && customerId !== 'All') {
      whereSql += ' AND s.customer_account_id = ? ';
      params.push(Number(customerId));
    }

    if (paymentMode && paymentMode !== 'All') {
      whereSql += ' AND s.payment_mode = ? ';
      params.push(String(paymentMode));
    }

    if (invoiceType && invoiceType !== 'All') {
      whereSql += ' AND s.invoice_type = ? ';
      params.push(String(invoiceType));
    }

    if (salesman && salesman !== 'All') {
      whereSql += ' AND s.salesman LIKE ? ';
      params.push(`%${String(salesman).trim()}%`);
    }

    if (salesmanId && salesmanId !== 'All') {
      whereSql += ' AND s.salesman_id = ? ';
      params.push(Number(salesmanId));
    }

    if (deliverymanId && deliverymanId !== 'All') {
      whereSql += ' AND s.deliveryman_id = ? ';
      params.push(Number(deliverymanId));
    }

    if (deliveryStatus && deliveryStatus !== 'All') {
      whereSql += ' AND s.delivery_status = ? ';
      params.push(String(deliveryStatus));
    }

    if (startDate) {
      whereSql += ' AND s.invoice_date >= ? ';
      params.push(String(startDate));
    }

    if (endDate) {
      whereSql += ' AND s.invoice_date <= ? ';
      params.push(String(endDate));
    }

    if (q && String(q).trim() !== '') {
      const term = `%${String(q).trim()}%`;
      whereSql += ` AND (
        s.invoice_number LIKE ?
        OR s.customer_name LIKE ?
        OR COALESCE(s.buyer_name, '') LIKE ?
        OR a.account_code LIKE ?
        OR s.salesman LIKE ?
        OR s.remarks LIKE ?
      ) `;
      params.push(term, term, term, term, term, term);
    }

    const countRow = db
      .prepare(`
        SELECT COUNT(*) as totalCount,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.gross_total ELSE 0 END), 0) as totalGross,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.discount_amount ELSE 0 END), 0) as totalDiscount,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.tax_amount ELSE 0 END), 0) as totalTax,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.advance_tax_amount ELSE 0 END), 0) as totalAdvanceTax,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.net_total ELSE 0 END), 0) as totalNet,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.paid_amount ELSE 0 END), 0) as totalPaid,
               COALESCE(SUM(CASE WHEN s.status = 'completed' THEN s.balance_amount ELSE 0 END), 0) as totalBalance
        FROM sales s
        LEFT JOIN accounts a ON s.customer_account_id = a.id
        ${whereSql}
      `)
      .get(...params) as Record<string, number>;

    const isExportAll = req.query.exportAll === 'true' || req.query.all === 'true';
    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = isExportAll
      ? 10000
      : Math.min(1000, Math.max(10, parseInt(String(pageSize), 10) || 50));
    const offset = isExportAll ? 0 : (pageNum - 1) * limitNum;

    const rows = db
      .prepare(`
        SELECT
          s.*,
          COALESCE(NULLIF(TRIM(s.customer_name), ''), a.account_name, 'Walk-in Cash Customer') as customer_name,
          COALESCE(s.paid_amount, 0) as paid_amount,
          COALESCE(s.buyer_name, '') as buyer_name,
          a.account_code as customer_code,
          a.phone as customer_phone,
          a.city as customer_city,
          a.ntn as customer_ntn,
          payAcc.account_name as payment_account_name,
          (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) as item_count
        FROM sales s
        LEFT JOIN accounts a ON s.customer_account_id = a.id
        LEFT JOIN accounts payAcc ON s.payment_account_id = payAcc.id
        ${whereSql}
        ORDER BY s.invoice_date DESC, s.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limitNum, offset) as Array<Record<string, unknown>>;

    if (rows.length > 0) {
      const saleIds = rows.map((r) => Number(r.id));
      const placeholders = saleIds.map(() => '?').join(',');
      const allSaleItems = db
        .prepare(`
          SELECT
            si.*,
            COALESCE(NULLIF(TRIM(si.company_name), ''), i.company_name, '') as company_name,
            COALESCE(NULLIF(TRIM(si.item_name), ''), i.item_name, '') as item_name,
            COALESCE(NULLIF(TRIM(i.item_name_urdu), ''), '') as item_name_urdu,
            COALESCE(NULLIF(TRIM(si.item_code), ''), i.item_code, '') as item_code,
            COALESCE(NULLIF(TRIM(si.variant_code), ''), iv.variant_code, NULL) as variant_code,
            COALESCE(NULLIF(TRIM(si.variant_name), ''), iv.variant_name, NULL) as variant_name,
            COALESCE(NULLIF(TRIM(iv.thumbnail_url), ''), NULLIF(TRIM(iv.image_url), ''), i.thumbnail_url, i.image_url, '') as thumbnail_url
          FROM sale_items si
          LEFT JOIN items i ON (si.item_id = i.id OR (COALESCE(si.item_id, 0) = 0 AND LOWER(TRIM(si.item_code)) = LOWER(TRIM(i.item_code))))
          LEFT JOIN item_variants iv ON iv.id = si.variant_id
          WHERE si.sale_id IN (${placeholders})
          ORDER BY si.sale_id DESC, si.id ASC
        `)
        .all(...saleIds) as Array<Record<string, unknown>>;

      const itemsBySaleId = new Map<number, Array<Record<string, unknown>>>();
      for (const item of allSaleItems) {
        const sid = Number(item.sale_id);
        if (!itemsBySaleId.has(sid)) {
          itemsBySaleId.set(sid, []);
        }
        itemsBySaleId.get(sid)!.push(item);
      }

      for (const row of rows) {
        row.items = itemsBySaleId.get(Number(row.id)) || [];
      }
    }

    const cloudSync = getCloudSyncResponseMeta();
    const pendingTxIds = getPendingCloudClientTxIds();
    for (const row of rows) {
      row.sync_status = resolveSaleRowSyncStatus(row, cloudSync, pendingTxIds);
    }

    res.json({
      success: true,
      cloudSync,
      count: rows.length,
      totalCount: Number(countRow?.totalCount || 0),
      page: pageNum,
      pageSize: limitNum,
      summary: {
        totalGross: round2(countRow?.totalGross),
        totalDiscount: round2(countRow?.totalDiscount),
        totalTax: round2(countRow?.totalTax),
        totalAdvanceTax: round2(countRow?.totalAdvanceTax),
        totalNet: round2(countRow?.totalNet),
        totalPaid: round2(countRow?.totalPaid),
        totalBalance: round2(countRow?.totalBalance),
      },
      data: rows,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/item-history/:itemId
 * Retrieves Item History using the selected item's unique ItemCode (with itemId fallback):
 * 1) Latest 10 Sales Transactions (salesHistory) across all customers in descending date order
 * 2) Customer-specific previous sale history & Last Sale to currently selected customer (lastCustomerSale, customerSalesHistory)
 * 3) Latest 10 Purchase Transactions (purchaseHistory) & Last Purchase Cost in descending date order
 */
const handleGetItemHistory = (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const rawParam = String(req.params.itemId || '').trim();
    const rawQueryCode = String(req.query.itemCode || '').trim();
    const rawQueryItemId = Number(req.query.itemId || 0);
    const variantIdParam = Number(req.query.variantId || 0);
    const customerId = Number(req.query.customerId || 0);
    const salesOnly =
      String(req.query.salesOnly || '').trim().toLowerCase() === 'true' ||
      String(req.query.salesOnly || '').trim() === '1';

    const lookupCode = rawQueryCode || rawParam;
    if (!lookupCode && !rawQueryItemId) {
      return res.status(400).json({ success: false, error: 'Valid itemCode is required.' });
    }

    const itemSelectCols =
      'id, item_code, item_name, company_name, packing, purchase_price, trade_price, wholesale_price, retail_price, tax_percent';

    // 1. Primary lookup by explicit numeric item.id when provided, then unique ItemCode / historical code
    let itemRow: Record<string, unknown> | undefined;
    const explicitNumericId = rawQueryItemId > 0 ? rawQueryItemId : /^\d+$/.test(rawParam) ? Number(rawParam) : 0;
    if (rawQueryItemId > 0) {
      itemRow = db
        .prepare(`SELECT ${itemSelectCols} FROM items WHERE id = ? LIMIT 1`)
        .get(rawQueryItemId) as Record<string, unknown> | undefined;
    }

    if (!itemRow && lookupCode) {
      itemRow = db
        .prepare(`SELECT ${itemSelectCols} FROM items WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) LIMIT 1`)
        .get(lookupCode) as Record<string, unknown> | undefined;

      // Check item_variants variant_code if a variant code was passed
      if (!itemRow) {
        try {
          const varMatch = db
            .prepare('SELECT parent_item_id AS item_id FROM item_variants WHERE LOWER(TRIM(variant_code)) = LOWER(TRIM(?)) AND parent_item_id IS NOT NULL LIMIT 1')
            .get(lookupCode) as { item_id: number } | undefined;
          if (varMatch?.item_id) {
            itemRow = db
              .prepare(`SELECT ${itemSelectCols} FROM items WHERE id = ? LIMIT 1`)
              .get(Number(varMatch.item_id)) as Record<string, unknown> | undefined;
          }
        } catch {
          // ignore
        }
      }

      // Check item_code_history if code was previously reassigned
      if (!itemRow) {
        try {
          const histMatch = db
            .prepare('SELECT item_id FROM item_code_history WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) AND item_id IS NOT NULL LIMIT 1')
            .get(lookupCode) as { item_id: number } | undefined;
          if (histMatch?.item_id) {
            itemRow = db
              .prepare(`SELECT ${itemSelectCols} FROM items WHERE id = ? LIMIT 1`)
              .get(Number(histMatch.item_id)) as Record<string, unknown> | undefined;
          }
        } catch {
          // ignore if item_code_history table not yet created
        }
      }
    }

    // 2. Final fallback lookup by numeric path parameter
    if (!itemRow && explicitNumericId > 0) {
      itemRow = db
        .prepare(`SELECT ${itemSelectCols} FROM items WHERE id = ? LIMIT 1`)
        .get(explicitNumericId) as Record<string, unknown> | undefined;
    }

    if (!itemRow) {
      return res.status(404).json({ success: false, error: 'Item not found for the specified ItemCode.' });
    }

    const resolvedItemId = Number(itemRow.id);
    const canonicalItemCode = String(itemRow.item_code || lookupCode).trim();

    // Collect all unique item_code values for this item (current item_code + any historical codes linked to item_id)
    const codeSet = new Set<string>();
    if (canonicalItemCode) codeSet.add(canonicalItemCode.toLowerCase());
    if (lookupCode) codeSet.add(lookupCode.toLowerCase());
    try {
      const histCodes = db
        .prepare('SELECT item_code FROM item_code_history WHERE item_id = ?')
        .all(resolvedItemId) as Array<{ item_code: string }>;
      for (const hc of histCodes) {
        const c = String(hc?.item_code || '').trim().toLowerCase();
        if (c) codeSet.add(c);
      }
    } catch {
      // ignore
    }

    const codeList = Array.from(codeSet);
    const codePlaceholders = codeList.length > 0 ? codeList.map(() => '?').join(',') : "''";

    const saleSelectSql = `
      SELECT
        si.id as sale_item_id,
        si.sale_id,
        COALESCE(si.item_id, i.id, ?) as item_id,
        si.variant_id,
        COALESCE(NULLIF(TRIM(si.variant_code), ''), iv.variant_code, NULL) as variant_code,
        COALESCE(NULLIF(TRIM(si.variant_name), ''), iv.variant_name, NULL) as variant_name,
        COALESCE(NULLIF(TRIM(i.item_code), ''), NULLIF(TRIM(si.item_code), ''), ?) as item_code,
        COALESCE(NULLIF(TRIM(i.item_name), ''), NULLIF(TRIM(si.item_name), ''), '') as item_name,
        COALESCE(si.packing, i.packing, '') as packing,
        COALESCE(si.batch_number, '') as batch_number,
        COALESCE(si.expiry_date, '') as expiry_date,
        COALESCE(si.quantity, 0) as quantity,
        COALESCE(si.bonus_quantity, 0) as bonus_quantity,
        COALESCE(si.loose_quantity, 0) as loose_quantity,
        COALESCE(si.total_units, 0) as total_units,
        COALESCE(si.unit_price, 0) as unit_price,
        COALESCE(si.loose_rate, 0) as loose_rate,
        COALESCE(si.discount_1_percent, 0) as discount_1_percent,
        COALESCE(si.discount_2_percent, 0) as discount_2_percent,
        COALESCE(si.net_rate, 0) as net_rate,
        COALESCE(si.discount_percent, 0) as discount_percent,
        COALESCE(si.discount_amount, 0) as discount_amount,
        COALESCE(si.tax_percent, 0) as tax_percent,
        COALESCE(si.tax_amount, 0) as tax_amount,
        COALESCE(si.line_total, 0) as line_total,
        s.invoice_number,
        s.invoice_date,
        COALESCE(s.invoice_type, 'Retail') as invoice_type,
        COALESCE(s.payment_mode, 'Cash') as payment_mode,
        COALESCE(s.customer_account_id, 0) as customer_account_id,
        COALESCE(NULLIF(TRIM(a.account_name), ''), NULLIF(TRIM(s.customer_name), ''), 'Walk-in Cash Customer') as customer_name,
        COALESCE(s.buyer_name, '') as buyer_name,
        COALESCE(s.salesman, '') as salesman
      FROM sale_items si
      INNER JOIN sales s ON s.id = si.sale_id
      LEFT JOIN items i ON i.id = si.item_id
      LEFT JOIN item_variants iv ON iv.id = si.variant_id
      LEFT JOIN accounts a ON a.id = s.customer_account_id
    `;

    const variantFilterSaleSql = variantIdParam > 0 ? ' AND si.variant_id = ? ' : '';
    const variantFilterSaleParams = variantIdParam > 0 ? [variantIdParam] : [];

    // 1. Customer-Specific Confirmed Sales History (strictly filtered by AccountID AND ItemID)
    let customerSalesHistory: Array<Record<string, unknown>> = [];
    if (customerId > 0) {
      customerSalesHistory = db
        .prepare(`
          ${saleSelectSql}
          WHERE (
            si.item_id = ?
            OR (
              (si.item_id IS NULL OR si.item_id = 0)
              AND LOWER(TRIM(COALESCE(NULLIF(TRIM(si.item_code), ''), i.item_code, ''))) IN (${codePlaceholders})
            )
          )
            AND s.customer_account_id = ?
            ${variantFilterSaleSql}
            AND LOWER(TRIM(COALESCE(s.status, 'completed'))) IN ('completed', 'posted')
          ORDER BY DATE(s.invoice_date) DESC, s.invoice_date DESC, s.id DESC, s.invoice_number DESC, si.id DESC
          LIMIT 25
        `)
        .all(resolvedItemId, canonicalItemCode, resolvedItemId, ...codeList, customerId, ...variantFilterSaleParams) as Array<Record<string, unknown>>;
      customerSalesHistory = customerSalesHistory.map((row) => {
        const seq = resolveLineSequentialDiscounts(row as any, Number(row.unit_price || 0));
        return {
          ...row,
          discount_1_percent: seq.discount_1_percent,
          discount_2_percent: seq.discount_2_percent,
          net_rate: seq.net_rate,
        };
      });
    }

    const lastCustomerSale = customerSalesHistory.length > 0 ? customerSalesHistory[0] : null;
    const previousCustomerSaleBeforeLast = customerSalesHistory.length > 1 ? customerSalesHistory[1] : null;

    if (salesOnly) {
      return res.json({
        success: true,
        itemCode: canonicalItemCode,
        item: itemRow,
        customerId: customerId > 0 ? customerId : null,
        hasCustomerHistory: customerSalesHistory.length > 0,
        lastCustomerSale,
        previousCustomerSaleBeforeLast,
        customerSalesHistory,
        salesHistory: customerSalesHistory,
        lastPurchase: null,
        purchaseHistory: [],
      });
    }

    // 2. Latest 10 Sales Transactions across all customers (used by Purchase Item History view)
    const salesHistory = db
      .prepare(`
        ${saleSelectSql}
        WHERE (
          si.item_id = ?
          OR (
            (si.item_id IS NULL OR si.item_id = 0)
            AND LOWER(TRIM(COALESCE(NULLIF(TRIM(si.item_code), ''), i.item_code, ''))) IN (${codePlaceholders})
          )
        )
          ${variantFilterSaleSql}
          AND LOWER(TRIM(COALESCE(s.status, 'completed'))) IN ('completed', 'posted')
        ORDER BY DATE(s.invoice_date) DESC, s.invoice_date DESC, s.id DESC, s.invoice_number DESC, si.id DESC
        LIMIT 10
      `)
      .all(resolvedItemId, canonicalItemCode, resolvedItemId, ...codeList, ...variantFilterSaleParams) as Array<Record<string, unknown>>;
    const enrichedSalesHistory = salesHistory.map((row) => {
      const seq = resolveLineSequentialDiscounts(row as any, Number(row.unit_price || 0));
      return {
        ...row,
        discount_1_percent: seq.discount_1_percent,
        discount_2_percent: seq.discount_2_percent,
        net_rate: seq.net_rate,
      };
    });

    // 3. Latest 10 Confirmed Purchase Transactions for this ItemCode (used by Purchase Item History view)
    const variantFilterPurSql = variantIdParam > 0 ? ' AND pi.variant_id = ? ' : '';
    const variantFilterPurParams = variantIdParam > 0 ? [variantIdParam] : [];
    const purchaseHistory = (db
      .prepare(`
        SELECT
          pi.id as purchase_item_id,
          pi.purchase_id,
          COALESCE(pi.item_id, it.id, ?) as item_id,
          pi.variant_id,
          COALESCE(NULLIF(TRIM(pi.variant_code), ''), iv.variant_code, NULL) as variant_code,
          COALESCE(NULLIF(TRIM(pi.variant_name), ''), iv.variant_name, NULL) as variant_name,
          COALESCE(NULLIF(TRIM(it.item_code), ''), NULLIF(TRIM(pi.item_code), ''), ?) as item_code,
          COALESCE(NULLIF(TRIM(it.item_name), ''), NULLIF(TRIM(pi.item_name), ''), '') as item_name,
          COALESCE(pi.batch_number, '') as batch_number,
          COALESCE(pi.manufacturing_date, '') as manufacturing_date,
          COALESCE(pi.expiry_date, '') as expiry_date,
          COALESCE(pi.packing, it.packing, '') as packing,
          COALESCE(pi.quantity, 0) as quantity,
          COALESCE(pi.loose_quantity, 0) as loose_quantity,
          COALESCE(pi.bonus_quantity, 0) as bonus_quantity,
          COALESCE(pi.purchase_rate, 0) as purchase_price,
          COALESCE(NULLIF(inv.trade_price, 0), it.trade_price, 0) as trade_price,
          COALESCE(NULLIF(inv.wholesale_price, 0), it.wholesale_price, 0) as wholesale_price,
          COALESCE(NULLIF(pi.mrp_rate, 0), inv.retail_price, it.retail_price, 0) as retail_price,
          COALESCE(pi.discount_1_percent, 0) as discount_1_percent,
          COALESCE(pi.discount_2_percent, 0) as discount_2_percent,
          COALESCE(pi.net_rate, 0) as net_rate,
          COALESCE(pi.discount_percent, 0) as discount_percent,
          COALESCE(pi.discount_amount, 0) as discount_amount,
          COALESCE(pi.tax_percent, 0) as tax_percent,
          COALESCE(pi.tax_amount, 0) as tax_amount,
          COALESCE(pi.line_total, 0) as line_total,
          CASE
            WHEN (COALESCE(pi.quantity, 0) + COALESCE(pi.bonus_quantity, 0)) > 0
            THEN ROUND(COALESCE(pi.line_total, 0) / (COALESCE(pi.quantity, 0) + COALESCE(pi.bonus_quantity, 0)), 2)
            ELSE COALESCE(pi.purchase_rate, 0)
          END as effective_cost_per_pack,
          p.bill_number,
          p.bill_number as invoice_number,
          COALESCE(p.supplier_invoice_number, '') as supplier_invoice_no,
          p.bill_date,
          p.bill_date as invoice_date,
          p.supplier_account_id,
          COALESCE(NULLIF(TRIM(a.account_name), ''), 'Supplier') as supplier_name
        FROM purchase_items pi
        INNER JOIN purchases p ON p.id = pi.purchase_id
        LEFT JOIN accounts a ON a.id = p.supplier_account_id
        LEFT JOIN items it ON it.id = pi.item_id
        LEFT JOIN item_variants iv ON iv.id = pi.variant_id
        LEFT JOIN inventory inv ON inv.id = pi.inventory_id
        WHERE (
          pi.item_id = ?
          OR (
            (pi.item_id IS NULL OR pi.item_id = 0)
            AND LOWER(TRIM(COALESCE(NULLIF(TRIM(pi.item_code), ''), it.item_code, ''))) IN (${codePlaceholders})
          )
        )
          ${variantFilterPurSql}
          AND LOWER(TRIM(COALESCE(p.status, 'completed'))) IN ('completed', 'posted')
        ORDER BY DATE(p.bill_date) DESC, p.bill_date DESC, p.id DESC, p.bill_number DESC, pi.id DESC
        LIMIT 10
      `)
      .all(resolvedItemId, canonicalItemCode, resolvedItemId, ...codeList, ...variantFilterPurParams) as Array<Record<string, unknown>>).map((row) => {
      const seq = resolveLineSequentialDiscounts(row as any, Number(row.purchase_price || 0));
      return {
        ...row,
        discount_1_percent: seq.discount_1_percent,
        discount_2_percent: seq.discount_2_percent,
        net_rate: seq.net_rate,
      };
    });

    const lastPurchase = purchaseHistory.length > 0 ? purchaseHistory[0] : null;

    return res.json({
      success: true,
      itemCode: canonicalItemCode,
      item: itemRow,
      customerId: customerId || null,
      hasCustomerHistory: customerSalesHistory.length > 0,
      lastCustomerSale,
      previousCustomerSaleBeforeLast,
      customerSalesHistory,
      salesHistory: enrichedSalesHistory,
      lastPurchase,
      purchaseHistory,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
};

salesRouter.get('/item-history', handleGetItemHistory);
salesRouter.get('/item-history/:itemId', handleGetItemHistory);

/**
 * GET /api/sales/price-history/:itemId?customerId=...&itemCode=...&excludeSaleId=...
 * Customer + Item specific Sales Price & Loose Rate History (saved completed invoices, sorted newest date DESC then transaction ID / invoice sequence DESC).
 */
salesRouter.get('/price-history/:itemId', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const rawParam = String(req.params.itemId || '').trim();
    const rawQueryCode = String(req.query.itemCode || '').trim();
    const paramId = /^\d+$/.test(rawParam) ? Number(rawParam) : 0;
    const rawCustomerId = Number(req.query.customerId || 0);
    const excludeSaleId = Number(req.query.excludeSaleId || 0);

    let itemRow: { id: number; item_code: string; item_name: string } | undefined;
    if (rawQueryCode) {
      itemRow = db
        .prepare('SELECT id, item_code, item_name FROM items WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) LIMIT 1')
        .get(rawQueryCode) as { id: number; item_code: string; item_name: string } | undefined;
    }
    if (!itemRow && paramId > 0) {
      itemRow = db
        .prepare('SELECT id, item_code, item_name FROM items WHERE id = ? LIMIT 1')
        .get(paramId) as { id: number; item_code: string; item_name: string } | undefined;
    }
    if (!itemRow && rawParam && !paramId) {
      itemRow = db
        .prepare('SELECT id, item_code, item_name FROM items WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) LIMIT 1')
        .get(rawParam) as { id: number; item_code: string; item_name: string } | undefined;
    }

    if (!itemRow && !rawQueryCode && !rawParam) {
      return res.status(400).json({ success: false, error: 'Valid itemId or itemCode is required.' });
    }

    const resolvedItemId = Number(itemRow?.id || paramId || 0);
    const canonicalItemCode = String(itemRow?.item_code || rawQueryCode || rawParam || '').trim();
    const canonicalItemName = String(itemRow?.item_name || '').trim();

    const codeSet = new Set<string>();
    if (canonicalItemCode) codeSet.add(canonicalItemCode.toLowerCase());
    if (rawQueryCode) codeSet.add(rawQueryCode.toLowerCase());
    if (rawParam && !paramId) codeSet.add(rawParam.toLowerCase());
    if (resolvedItemId > 0) {
      try {
        const histCodes = db
          .prepare('SELECT item_code FROM item_code_history WHERE item_id = ?')
          .all(resolvedItemId) as Array<{ item_code: string }>;
        for (const hc of histCodes) {
          const c = String(hc?.item_code || '').trim().toLowerCase();
          if (c) codeSet.add(c);
        }
      } catch {
        // ignore if item_code_history table not present
      }
    }
    const codeList = Array.from(codeSet);
    const codePlaceholders = codeList.length > 0 ? codeList.map(() => '?').join(',') : "''";

    const effectiveCustomerId = rawCustomerId > 0 ? rawCustomerId : getSystemAccountId('CUS-1001');

    let customerName = 'Walk-in Cash Customer';
    if (effectiveCustomerId > 0) {
      const custRow = db
        .prepare('SELECT id, account_name FROM accounts WHERE id = ?')
        .get(effectiveCustomerId) as { id: number; account_name: string } | undefined;
      if (custRow?.account_name) {
        customerName = custRow.account_name;
      }
    }

    const records =
      effectiveCustomerId > 0
        ? (db
            .prepare(`
              SELECT
                si.id as sale_item_id,
                si.sale_id,
                s.invoice_date,
                s.invoice_number,
                COALESCE(NULLIF(TRIM(si.item_code), ''), NULLIF(TRIM(i.item_code), ''), ?) as item_code,
                COALESCE(NULLIF(TRIM(si.item_name), ''), i.item_name, ?) as item_name,
                COALESCE(si.quantity, 0) as quantity,
                COALESCE(si.loose_quantity, 0) as loose_quantity,
                COALESCE(si.unit_price, 0) as unit_price,
                COALESCE(
                  NULLIF(si.loose_rate, 0),
                  ROUND(COALESCE(si.unit_price, 0) / MAX(1, COALESCE(NULLIF(si.units_per_pack, 0), NULLIF(i.units_per_pack, 0), 1)), 2),
                  0
                ) as loose_rate,
                COALESCE(si.discount_1_percent, 0) as discount_1_percent,
                COALESCE(si.discount_2_percent, 0) as discount_2_percent,
                COALESCE(si.net_rate, 0) as net_rate,
                COALESCE(si.discount_percent, 0) as discount_percent,
                COALESCE(si.discount_amount, 0) as discount_amount,
                COALESCE(si.line_total, 0) as line_total
              FROM sale_items si
              INNER JOIN sales s ON s.id = si.sale_id
              LEFT JOIN items i ON i.id = si.item_id
              WHERE s.customer_account_id = ?
                AND (
                  LOWER(TRIM(COALESCE(NULLIF(TRIM(si.item_code), ''), i.item_code, ''))) IN (${codePlaceholders})
                  OR (si.item_id = ? AND ? > 0)
                )
                AND LOWER(TRIM(COALESCE(s.status, 'completed'))) IN ('completed', 'posted')
                AND (? <= 0 OR s.id != ?)
              ORDER BY DATE(s.invoice_date) DESC, s.invoice_date DESC, s.id DESC, s.invoice_number DESC, si.id DESC
              LIMIT 50
            `)
            .all(
              canonicalItemCode,
              canonicalItemName,
              effectiveCustomerId,
              ...codeList,
              resolvedItemId,
              resolvedItemId,
              excludeSaleId,
              excludeSaleId
            ) as Array<Record<string, unknown>>).map((row) => {
              const seq = resolveLineSequentialDiscounts(row as any, Number(row.unit_price || 0));
              return {
                ...row,
                unit_price: round2(Number(row.unit_price || 0)),
                loose_rate: round2(Number(row.loose_rate || 0)),
                discount_1_percent: seq.discount_1_percent,
                discount_2_percent: seq.discount_2_percent,
                net_rate: seq.net_rate,
              };
            })
        : [];

    return res.json({
      success: true,
      itemId: resolvedItemId,
      customerId: effectiveCustomerId > 0 ? effectiveCustomerId : null,
      customerName,
      itemCode: canonicalItemCode,
      itemName: canonicalItemName,
      records,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/item-log/:itemId
 * Complete Item Transaction Log (Item Master header + Live Stock + ALL Sales & ALL Purchases across all parties).
 */
salesRouter.get('/item-log/:itemId', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const itemId = Number(req.params.itemId || 0);

    if (!itemId) {
      return res.status(400).json({ success: false, error: 'Valid itemId is required.' });
    }

    const itemRow = db
      .prepare(`
        SELECT
          id, item_code, item_name, COALESCE(company_name, '') as company_name,
          COALESCE(generic_name, '') as generic_name, COALESCE(barcode, '') as barcode,
          COALESCE(packing, '1x1') as packing,
          COALESCE(purchase_price, 0) as purchase_price,
          COALESCE(trade_price, 0) as trade_price,
          COALESCE(wholesale_price, 0) as wholesale_price,
          COALESCE(retail_price, 0) as retail_price,
          COALESCE(opening_stock, 0) as opening_stock
        FROM items
        WHERE id = ?
      `)
      .get(itemId) as Record<string, any> | undefined;

    if (!itemRow) {
      return res.status(404).json({ success: false, error: 'Item not found.' });
    }

    const parsed = parsePacking(String(itemRow.packing || '1x1'), itemRow);
    const stockAgg = db
      .prepare(`
        SELECT
          COUNT(*) as batch_count,
          COALESCE(SUM(current_pack_qty), 0) as pack_stock,
          COALESCE(SUM(total_stock_units), 0) as unit_stock
        FROM inventory
        WHERE item_id = ?
          AND COALESCE(status, 'in_stock') != 'discontinued'
      `)
      .get(itemId) as { batch_count: number; pack_stock: number; unit_stock: number };

    const hasBatches = Number(stockAgg?.batch_count || 0) > 0;
    const currentStockPacks = round2(
      hasBatches ? stockAgg.pack_stock : Number(itemRow.opening_stock || 0)
    );
    const currentStockUnits = round2(
      hasBatches
        ? stockAgg.unit_stock
        : Number(itemRow.opening_stock || 0) * Math.max(1, parsed.unitsPerPack)
    );

    const rawSales = db
      .prepare(`
        SELECT
          si.id as sale_item_id,
          si.sale_id,
          s.invoice_date,
          s.invoice_number,
          COALESCE(NULLIF(TRIM(s.customer_name), ''), a.account_name, 'Walk-in Cash Customer') as customer_name,
          COALESCE(s.buyer_name, '') as buyer_name,
          COALESCE(NULLIF(TRIM(si.item_code), ''), i.item_code, '') as item_code,
          COALESCE(NULLIF(TRIM(si.item_name), ''), i.item_name, '') as item_name,
          si.variant_id,
          COALESCE(NULLIF(TRIM(si.variant_code), ''), iv.variant_code, NULL) as variant_code,
          COALESCE(NULLIF(TRIM(si.variant_name), ''), iv.variant_name, NULL) as variant_name,
          COALESCE(si.quantity, 0) as quantity,
          COALESCE(si.loose_quantity, 0) as loose_quantity,
          COALESCE(si.bonus_quantity, 0) as bonus_quantity,
          COALESCE(si.unit_price, 0) as unit_price,
          COALESCE(si.loose_rate, 0) as loose_rate,
          COALESCE(si.discount_1_percent, 0) as discount_1_percent,
          COALESCE(si.discount_2_percent, 0) as discount_2_percent,
          COALESCE(si.net_rate, 0) as net_rate,
          COALESCE(si.discount_percent, 0) as discount_percent,
          COALESCE(si.discount_amount, 0) as discount_amount,
          COALESCE(si.tax_amount, 0) as tax_amount,
          COALESCE(si.taxable_amount, 0) as taxable_amount,
          COALESCE(si.line_total, 0) as line_total,
          COALESCE(si.units_per_pack, 1) as units_per_pack,
          COALESCE(si.total_units, 0) as total_units,
          COALESCE(si.cost_price_per_unit, 0) as cost_price_per_unit
        FROM sale_items si
        INNER JOIN sales s ON s.id = si.sale_id
        LEFT JOIN accounts a ON a.id = s.customer_account_id
        LEFT JOIN items i ON i.id = si.item_id
        LEFT JOIN item_variants iv ON iv.id = si.variant_id
        WHERE si.item_id = ?
          AND s.status = 'completed'
        ORDER BY s.invoice_date DESC, s.invoice_number DESC, s.id DESC, si.id DESC
      `)
      .all(itemId) as Array<Record<string, any>>;

    const salesHistory = rawSales.map((row) => {
      const costPerUnit = Number(row.cost_price_per_unit || 0);
      const totalUnits = Number(row.total_units || 0);
      const hasReliableCost = costPerUnit > 0 && totalUnits !== 0;
      const netRevenue =
        Number(row.taxable_amount || 0) !== 0
          ? Number(row.taxable_amount)
          : Number(row.line_total || 0) - Number(row.tax_amount || 0);
      const profit = hasReliableCost ? round2(netRevenue - totalUnits * costPerUnit) : null;
      const seq = resolveLineSequentialDiscounts(row, Number(row.unit_price || 0));
      return {
        sale_item_id: Number(row.sale_item_id),
        sale_id: Number(row.sale_id),
        invoice_date: String(row.invoice_date || ''),
        invoice_number: String(row.invoice_number || ''),
        customer_name: String(row.customer_name || ''),
        buyer_name: String(row.buyer_name || ''),
        item_code: String(row.item_code || ''),
        item_name: String(row.item_name || ''),
        variant_id: row.variant_id ? Number(row.variant_id) : null,
        variant_code: row.variant_code ? String(row.variant_code) : null,
        variant_name: row.variant_name ? String(row.variant_name) : null,
        quantity: round2(row.quantity),
        loose_quantity: round2(row.loose_quantity),
        bonus_quantity: round2(row.bonus_quantity),
        unit_price: round2(row.unit_price),
        loose_rate: round2(row.loose_rate),
        discount_1_percent: seq.discount_1_percent,
        discount_2_percent: seq.discount_2_percent,
        net_rate: seq.net_rate,
        discount_percent: round2(row.discount_percent),
        discount_amount: round2(row.discount_amount),
        tax_amount: round2(row.tax_amount),
        line_total: round2(row.line_total),
        units_per_pack: Math.max(1, Number(row.units_per_pack || 1)),
        total_units: round2(totalUnits),
        cost_price_per_unit: round2(costPerUnit),
        has_reliable_cost: hasReliableCost,
        profit,
      };
    });

    const purchaseHistory = (db
      .prepare(`
        SELECT
          pi.id as purchase_item_id,
          pi.purchase_id,
          p.bill_date as purchase_date,
          p.bill_number as invoice_number,
          COALESCE(p.supplier_invoice_number, '') as supplier_invoice_number,
          COALESCE(a.account_name, 'Supplier') as supplier_name,
          COALESCE(NULLIF(TRIM(pi.item_code), ''), i.item_code, '') as item_code,
          COALESCE(NULLIF(TRIM(pi.item_name), ''), i.item_name, '') as item_name,
          pi.variant_id,
          COALESCE(NULLIF(TRIM(pi.variant_code), ''), iv.variant_code, NULL) as variant_code,
          COALESCE(NULLIF(TRIM(pi.variant_name), ''), iv.variant_name, NULL) as variant_name,
          COALESCE(pi.quantity, 0) as quantity,
          COALESCE(pi.bonus_quantity, 0) as bonus_quantity,
          COALESCE(pi.batch_number, '') as batch_number,
          COALESCE(pi.expiry_date, '') as expiry_date,
          COALESCE(pi.purchase_rate, 0) as purchase_price,
          COALESCE(NULLIF(inv.trade_price, 0), i.trade_price, 0) as trade_price,
          COALESCE(pi.discount_1_percent, 0) as discount_1_percent,
          COALESCE(pi.discount_2_percent, 0) as discount_2_percent,
          COALESCE(pi.net_rate, 0) as net_rate,
          COALESCE(pi.discount_percent, 0) as discount_percent,
          COALESCE(pi.discount_amount, 0) as discount_amount,
          COALESCE(pi.tax_percent, 0) as tax_percent,
          COALESCE(pi.tax_amount, 0) as tax_amount,
          COALESCE(pi.line_total, 0) as line_total
        FROM purchase_items pi
        INNER JOIN purchases p ON p.id = pi.purchase_id
        LEFT JOIN accounts a ON a.id = p.supplier_account_id
        LEFT JOIN items i ON i.id = pi.item_id
        LEFT JOIN item_variants iv ON iv.id = pi.variant_id
        LEFT JOIN inventory inv ON inv.id = pi.inventory_id
        WHERE pi.item_id = ?
          AND p.status = 'completed'
        ORDER BY p.bill_date DESC, p.bill_number DESC, p.id DESC, pi.id DESC
      `)
      .all(itemId) as Array<Record<string, any>>).map((row): Record<string, any> => {
        const seq = resolveLineSequentialDiscounts(row, Number(row.purchase_price || 0));
        return {
          ...row,
          discount_1_percent: seq.discount_1_percent,
          discount_2_percent: seq.discount_2_percent,
          net_rate: seq.net_rate,
        };
      });

    const totalSoldPacks = round2(salesHistory.reduce((s, r) => s + Number(r.quantity || 0), 0));
    const totalSoldLooseUnits = round2(salesHistory.reduce((s, r) => s + Number(r.loose_quantity || 0), 0));
    const totalSoldBonusPacks = round2(salesHistory.reduce((s, r) => s + Number(r.bonus_quantity || 0), 0));
    const totalPurchasedPacks = round2(purchaseHistory.reduce((s, r) => s + Number(r.quantity || 0), 0));
    const totalPurchasedBonusPacks = round2(purchaseHistory.reduce((s, r) => s + Number(r.bonus_quantity || 0), 0));

    return res.json({
      success: true,
      header: {
        id: Number(itemRow.id),
        item_code: String(itemRow.item_code || ''),
        item_name: String(itemRow.item_name || ''),
        company_name: String(itemRow.company_name || ''),
        generic_name: String(itemRow.generic_name || ''),
        barcode: String(itemRow.barcode || ''),
        packing: String(itemRow.packing || '1x1'),
        units_per_pack: parsed.unitsPerPack,
        current_stock_packs: currentStockPacks,
        current_stock_units: currentStockUnits,
        purchase_price: round2(itemRow.purchase_price),
        trade_price: round2(itemRow.trade_price),
        wholesale_price: round2(itemRow.wholesale_price),
        retail_price: round2(itemRow.retail_price),
      },
      salesHistory,
      purchaseHistory,
      summary: {
        totalTransactionsCount: salesHistory.length + purchaseHistory.length,
        totalSalesCount: salesHistory.length,
        totalSoldPacks,
        totalSoldLooseUnits,
        totalSoldBonusPacks,
        totalPurchasesCount: purchaseHistory.length,
        totalPurchasedPacks,
        totalPurchasedBonusPacks,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/:id
 * Fetch single Sales Invoice with 14-column line items & double-entry journal lines
 */
salesRouter.get('/:id', (req: Request, res: Response, next) => {
  const rawId = req.params.id;
  if (
    ['next-numbers', 'fast-search', 'item-history', 'price-history', 'item-log', 'returns', 'payments', 'ledgers', 'reports'].includes(
      rawId
    )
  ) {
    return next();
  }
  try {
    const db = getDatabase();
    const saleId = Number(rawId);
    const invoice = db
      .prepare(`
        SELECT
          s.*,
          COALESCE(NULLIF(TRIM(s.customer_name), ''), a.account_name, 'Walk-in Cash Customer') as customer_name,
          COALESCE(s.paid_amount, 0) as paid_amount,
          COALESCE(s.buyer_name, '') as buyer_name,
          a.account_code as customer_code,
          a.phone as customer_phone,
          a.address as customer_address,
          a.city as customer_city,
          a.ntn as customer_ntn,
          a.strn as customer_strn,
          payAcc.account_name as payment_account_name,
          payAcc.account_code as payment_account_code
        FROM sales s
        LEFT JOIN accounts a ON s.customer_account_id = a.id
        LEFT JOIN accounts payAcc ON s.payment_account_id = payAcc.id
        WHERE s.id = ?
      `)
      .get(saleId) as Record<string, unknown> | undefined;

    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Sales invoice not found.' });
    }

    const items = db
      .prepare(`
        SELECT
          si.*,
          COALESCE(NULLIF(TRIM(si.company_name), ''), i.company_name, '') as company_name,
          COALESCE(NULLIF(TRIM(i.item_name_urdu), ''), '') as item_name_urdu,
          COALESCE(NULLIF(TRIM(si.variant_code), ''), iv.variant_code, NULL) as variant_code,
          COALESCE(NULLIF(TRIM(si.variant_name), ''), iv.variant_name, NULL) as variant_name,
          COALESCE(NULLIF(TRIM(iv.thumbnail_url), ''), NULLIF(TRIM(iv.image_url), ''), i.thumbnail_url, i.image_url, '') as thumbnail_url,
          (si.total_units - si.returned_total_units) as eligible_return_units
        FROM sale_items si
        LEFT JOIN items i ON (si.item_id = i.id OR (COALESCE(si.item_id, 0) = 0 AND LOWER(TRIM(si.item_code)) = LOWER(TRIM(i.item_code))))
        LEFT JOIN item_variants iv ON iv.id = si.variant_id
        WHERE si.sale_id = ?
        ORDER BY si.id ASC
      `)
      .all(saleId) as Array<Record<string, any>>;

    const enrichedItems = items.map((row) => {
      const seq = resolveLineSequentialDiscounts(row, Number(row.unit_price || 0));
      return {
        ...row,
        discount_1_percent: seq.discount_1_percent,
        discount_2_percent: seq.discount_2_percent,
        net_rate: seq.net_rate,
      };
    });

    const journalIds = [
      Number(invoice.journal_entry_id || 0),
      Number(invoice.payment_journal_entry_id || 0),
    ].filter((id) => id > 0);

    let journalLines: Array<Record<string, unknown>> = [];
    if (journalIds.length > 0) {
      const placeholders = journalIds.map(() => '?').join(',');
      journalLines = db
        .prepare(`
          SELECT
            jel.*,
            je.entry_number,
            je.entry_date,
            je.reference_type as source_type,
            acc.account_code,
            acc.account_name,
            acc.account_group
          FROM journal_entry_lines jel
          JOIN journal_entries je ON jel.journal_entry_id = je.id
          JOIN accounts acc ON jel.account_id = acc.id
          WHERE jel.journal_entry_id IN (${placeholders})
          ORDER BY jel.id ASC
        `)
        .all(...journalIds) as Array<Record<string, unknown>>;
    }

    res.json({
      success: true,
      data: {
        ...invoice,
        items: enrichedItems,
        journalLines,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * Shared transactional processor for creating or updating a Sales Invoice
 */
export function processSaleUpsert(saleId: number | null, body: Record<string, unknown>) {
  const db = getDatabase();

  const tx = db.transaction(() => {
    let existingSaleRow: { invoice_number: string; status: string } | undefined;
    // Preserve historical cost_price_per_unit on already-completed invoices when editing
    const preservedCompletedLineCosts = new Map<string, number>();
    if (saleId) {
      existingSaleRow = db
        .prepare('SELECT invoice_number, status FROM sales WHERE id = ?')
        .get(saleId) as { invoice_number: string; status: string } | undefined;
      if (!existingSaleRow) {
        throw new Error(`Sales invoice #${saleId} not found.`);
      }
      if (String(existingSaleRow.status || '').trim().toLowerCase() === 'completed') {
        const prevLines = db
          .prepare(
            'SELECT item_id, COALESCE(variant_id, 0) as variant_key, cost_price_per_unit FROM sale_items WHERE sale_id = ? ORDER BY id ASC'
          )
          .all(saleId) as Array<{ item_id: number; variant_key: number; cost_price_per_unit: number }>;
        for (const pl of prevLines) {
          const prevCost = Number(pl.cost_price_per_unit || 0);
          if (Number.isFinite(prevCost) && prevCost > 0) {
            const k = `${Number(pl.item_id)}:${Number(pl.variant_key || 0)}`;
            if (!preservedCompletedLineCosts.has(k)) {
              preservedCompletedLineCosts.set(k, prevCost);
            }
          }
        }
      }
      revertCompletedSaleEffects(saleId);
    }

    const normalizedSaleStatus = normalizeInvoiceStatus(body.status, 'completed');
    if (!['draft', 'held', 'completed'].includes(normalizedSaleStatus)) {
      throw new Error('Invalid invoice status. Must be draft, held, or completed.');
    }
    const status = normalizedSaleStatus as 'draft' | 'held' | 'completed';

    const invoiceDate = String(body.invoice_date || getPakistanDateISO()).trim();

    const invoiceType = String(body.invoice_type || 'Retail') === 'Wholesale' ? 'Wholesale' : 'Retail';
    const paymentMode = ['Cash', 'Credit', 'Partial', 'Bank'].includes(String(body.payment_mode))
      ? String(body.payment_mode)
      : 'Cash';

    // Resolve Salesman (by salesman_id or salesman name)
    let salesmanId: number | null = body.salesman_id ? Number(body.salesman_id) : null;
    let salesman = String(body.salesman || '').trim();
    if (salesmanId) {
      const smRow = db
        .prepare("SELECT id, COALESCE(NULLIF(TRIM(full_name), ''), name) as name FROM salesmen WHERE id = ?")
        .get(salesmanId) as { id: number; name: string } | undefined;
      if (smRow) {
        salesman = smRow.name;
      } else {
        salesmanId = null;
      }
    } else if (salesman) {
      const smByName = db
        .prepare("SELECT id, COALESCE(NULLIF(TRIM(full_name), ''), name) as name FROM salesmen WHERE LOWER(name) = LOWER(?) OR LOWER(full_name) = LOWER(?) LIMIT 1")
        .get(salesman, salesman) as { id: number; name: string } | undefined;
      if (smByName) {
        salesmanId = smByName.id;
        salesman = smByName.name;
      }
    }
    if (!salesman) {
      salesman = 'Counter Pharmacist';
    }

    // Resolve Deliveryman & Delivery Tracking (completely independent of Salesman)
    let deliverymanId: number | null = body.deliveryman_id ? Number(body.deliveryman_id) : null;
    let deliverymanName: string | null = body.deliveryman_name ? String(body.deliveryman_name).trim() : null;
    if (deliverymanId) {
      const dmRow = db
        .prepare('SELECT id, name FROM deliverymen WHERE id = ?')
        .get(deliverymanId) as { id: number; name: string } | undefined;
      if (dmRow) {
        deliverymanName = dmRow.name;
      } else {
        deliverymanId = null;
      }
    } else if (deliverymanName) {
      const dmByName = db
        .prepare('SELECT id, name FROM deliverymen WHERE LOWER(name) = LOWER(?) LIMIT 1')
        .get(deliverymanName) as { id: number; name: string } | undefined;
      if (dmByName) {
        deliverymanId = dmByName.id;
        deliverymanName = dmByName.name;
      }
    }

    const validDeliveryStatuses = ['Pending', 'Assigned', 'Out for Delivery', 'Delivered', 'Failed', 'Returned'];
    const deliveryStatus = validDeliveryStatuses.includes(String(body.delivery_status))
      ? String(body.delivery_status)
      : deliverymanId
      ? 'Assigned'
      : 'Pending';
    const deliveryDate = body.delivery_date ? String(body.delivery_date).trim() : null;
    const deliveryTime = body.delivery_time ? String(body.delivery_time).trim() : null;
    const deliveryNotes = body.delivery_notes ? String(body.delivery_notes).trim() : null;
    const deliveryCharges = round2(Math.max(0, Number(body.delivery_charges || 0)));
    const deliveryCompletedBy =
      deliveryStatus === 'Delivered'
        ? String(body.delivery_completed_by || body.updated_by || 'Counter Staff')
        : null;
    const deliveryCompletedAt =
      deliveryStatus === 'Delivered' ? new Date().toISOString() : null;

    const companySettingsRow = db
      .prepare('SELECT allow_negative_stock, batch_wise_sales FROM company_settings ORDER BY id ASC LIMIT 1')
      .get() as { allow_negative_stock?: number; batch_wise_sales?: number } | undefined;
    const defaultAllowNeg =
      companySettingsRow && companySettingsRow.allow_negative_stock !== undefined
        ? Number(companySettingsRow.allow_negative_stock) === 1
        : true;
    const allowNegativeStock =
      body.allow_negative_stock !== undefined
        ? body.allow_negative_stock === true ||
          body.allow_negative_stock === 1 ||
          body.allow_negative_stock === '1' ||
          body.allow_negative_stock === 'true'
          ? 1
          : 0
        : defaultAllowNeg
        ? 1
        : 0;

    const defaultBatchWiseSales =
      companySettingsRow && companySettingsRow.batch_wise_sales !== undefined
        ? Number(companySettingsRow.batch_wise_sales) !== 0
        : true;
    const batchWiseSales =
      body.batch_wise_sales !== undefined
        ? !(
            body.batch_wise_sales === false ||
            body.batch_wise_sales === 0 ||
            body.batch_wise_sales === '0' ||
            body.batch_wise_sales === 'false'
          )
        : defaultBatchWiseSales;

    // Resolve customer account
    let customerAccountId = Number(body.customer_account_id || 0);
    if (!customerAccountId) {
      customerAccountId = getSystemAccountId('CUS-1001');
    }

    const customer = db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(customerAccountId) as Record<string, unknown> | undefined;

    if (!customer) {
      throw new Error('Selected Customer Account does not exist.');
    }

    const customerName = String(body.customer_name || customer.account_name || 'Walk-in Cash Customer').trim();
    const buyerName = String(body.buyer_name || '').trim();
    const rawDbFiler = String(customer.filer_status || '').trim();
    const rawBodyFiler = String(body.customer_filer_status || '').trim();
    const isCustomerTaxExempt = /exempt/i.test(rawDbFiler) || /exempt/i.test(rawBodyFiler);
    const customerFilerStatus: 'Filer' | 'Non-Filer' | 'Exempt' = isCustomerTaxExempt
      ? 'Exempt'
      : /non[-_\s]*filer/i.test(rawBodyFiler)
      ? 'Non-Filer'
      : /^filer$/i.test(rawBodyFiler)
      ? 'Filer'
      : /non[-_\s]*filer/i.test(rawDbFiler)
      ? 'Non-Filer'
      : 'Filer';

    const rawItems = Array.isArray(body.items)
      ? body.items
      : Array.isArray(body.lines)
      ? body.lines
      : [];
    if (status === 'completed' && rawItems.length === 0) {
      throw new Error('At least one medicine item is required to complete a Sales Invoice.');
    }

    let grossTotal = 0;
    let itemDiscountTotal = 0;
    let totalGst = 0;

    interface ProcessedSaleLine {
      itemId: number;
      variantId: number | null;
      variantKey: number;
      variantCode: string | null;
      variantName: string | null;
      inventoryId: number | null;
      itemCode: string;
      companyName: string;
      itemName: string;
      packing: string;
      unitsPerPack: number;
      stripsPerBox: number;
      batchNumber: string;
      expiryDate: string;
      availablePacks: number;
      availableUnits: number;
      quantity: number;
      bonusQuantity: number;
      unitPrice: number;
      discount1Percent: number;
      discount2Percent: number;
      netRate: number;
      discountPercent: number;
      discountAmount: number;
      looseQuantity: number;
      looseRate: number;
      totalUnits: number;
      costPricePerUnit: number;
      grossAmount: number;
      taxableAmount: number;
      taxType: ItemTaxType;
      taxValue: number;
      taxPercent: number;
      taxAmount: number;
      lineTotal: number;
      offerId: number | null;
      offerName: string;
      offerDiscountPercent: number;
      offerDiscountAmount: number;
      partyDiscountId: number | null;
      partyDiscountPercent: number;
      partyDiscountAmount: number;
      manualOverrideReason: string;
      fifoBatchesJson: string;
      remarks: string;
    }

    const processedLines: ProcessedSaleLine[] = [];

    for (let idx = 0; idx < rawItems.length; idx++) {
      const line = rawItems[idx] as Record<string, unknown>;
      const itemId = Number(line.item_id || 0);
      if (!itemId) continue;

      const itemRow = db
        .prepare('SELECT * FROM items WHERE id = ?')
        .get(itemId) as Record<string, unknown> | undefined;

      if (!itemRow) {
        throw new Error(`Row #${idx + 1}: Item ID ${itemId} does not exist in Items Master.`);
      }

      const variantId = line.variant_id ? Number(line.variant_id) : null;
      let variantRow: Record<string, unknown> | undefined;
      if (variantId) {
        variantRow = db
          .prepare('SELECT * FROM item_variants WHERE id = ? AND parent_item_id = ?')
          .get(variantId, itemId) as Record<string, unknown> | undefined;
        if (!variantRow) {
          throw new Error(`Row #${idx + 1}: Selected Variant ID ${variantId} does not belong to "${itemRow.item_name}".`);
        }
      }
      const variantKey = variantRow ? Number(variantRow.id) : 0;
      const variantCode = variantRow ? (String(variantRow.variant_code || '').trim() || null) : null;
      const variantName = variantRow ? (String(variantRow.variant_name || '').trim() || null) : null;
      const useVarCustom = Boolean(variantRow && Number(variantRow.use_parent_pricing ?? 1) === 0);

      const parsed = parsePacking(
        String(line.packing || variantRow?.packing || itemRow.packing || '1x1'),
        variantRow?.packing ? null : itemRow
      );
      const quantity = round2(Number(line.quantity ?? line.packs_quantity ?? 0));
      const looseQuantity = round2(Number(line.loose_quantity || 0));

      const baseWholesale = useVarCustom
        ? Number(variantRow?.wholesale_price || variantRow?.trade_price || variantRow?.retail_price || itemRow.wholesale_price || itemRow.trade_price || itemRow.retail_price)
        : Number(itemRow.wholesale_price || itemRow.trade_price || itemRow.retail_price);
      const baseRetail = useVarCustom
        ? Number(variantRow?.retail_price || itemRow.retail_price)
        : Number(itemRow.retail_price);

      const defaultBoxPrice =
        invoiceType === 'Wholesale'
          ? round2(baseWholesale)
          : round2(baseRetail);

      const rawPriceVal =
        line.unit_price !== undefined && line.unit_price !== '' ? line.unit_price : line.unit_rate;
      const unitPrice =
        rawPriceVal !== undefined && rawPriceVal !== ''
          ? round2(Math.max(0, Number(rawPriceVal)))
          : defaultBoxPrice;

      // Evaluate Trade Deals & Party Discounts automatically (variant-aware; bonus only applies to positive sales)
      const evalOffer = evaluateLineOfferAndPartyDiscount({
        itemId,
        variantId,
        quantity: Math.max(0, quantity),
        tradePrice: unitPrice,
        partyAccountId: customerAccountId,
        townId: customer.town_id ? Number(customer.town_id) : null,
        townName: String(customer.town_name || customer.city || ''),
        salesmanId,
        invoiceDate,
        manualDiscountPercent:
          line.manual_override_reason && line.discount_percent !== undefined
            ? Number(line.discount_percent)
            : null,
        manualBonusQuantity:
          line.bonus_quantity !== undefined && line.bonus_quantity !== ''
            ? Number(line.bonus_quantity)
            : null,
        manualOverrideReason: line.manual_override_reason ? String(line.manual_override_reason) : undefined,
        preferredInventoryId: line.inventory_id ? Number(line.inventory_id) : null,
      });

      const isExcelImport = body.is_excel_import === true;

      const bonusQuantity =
        quantity < 0 || looseQuantity < 0
          ? 0
          : line.bonus_quantity !== undefined && line.bonus_quantity !== ''
          ? round2(Math.max(0, Number(line.bonus_quantity)))
          : isExcelImport
          ? 0
          : evalOffer.bonus_quantity;

      const totalUnits = round2((quantity + bonusQuantity) * parsed.unitsPerPack + looseQuantity);

      if (status === 'completed' && quantity === 0 && bonusQuantity === 0 && looseQuantity === 0) {
        throw new Error(`Row #${idx + 1} (${itemRow.item_name}): Quantity or Loose Quantity cannot be zero.`);
      }

      const defaultItemLooseRate = round2(unitPrice / parsed.unitsPerPack);
      const looseRate =
        line.loose_rate !== undefined && line.loose_rate !== '' && Number(line.loose_rate) > 0
          ? round2(Math.max(0, Number(line.loose_rate)))
          : defaultItemLooseRate;

      const grossAmount = round2(quantity * unitPrice + looseQuantity * looseRate);

      const hasExplicitD1 =
        line.discount_1_percent !== undefined && line.discount_1_percent !== null && line.discount_1_percent !== '';
      const hasExplicitD2 =
        line.discount_2_percent !== undefined && line.discount_2_percent !== null && line.discount_2_percent !== '';
      const hasExplicitLegacyDisc =
        line.discount_percent !== undefined &&
        line.discount_percent !== null &&
        line.discount_percent !== '' &&
        Number(line.discount_percent) >= 0;

      const d1Input =
        hasExplicitD1 || hasExplicitD2
          ? clampDiscountPercent(line.discount_1_percent ?? 0)
          : hasExplicitLegacyDisc
            ? clampDiscountPercent(line.discount_percent)
            : isExcelImport
              ? 0
              : clampDiscountPercent(evalOffer.effective_discount_percent);
      const d2Input =
        hasExplicitD1 || hasExplicitD2 ? clampDiscountPercent(line.discount_2_percent ?? 0) : 0;

      const seqDisc = calculateSequentialLineDiscount({
        originalRate: unitPrice,
        looseRate,
        grossAmount,
        discount1Percent: d1Input,
        discount2Percent: d2Input,
      });

      const discount1Percent = seqDisc.discount_1_percent;
      const discount2Percent = seqDisc.discount_2_percent;
      let netRate = seqDisc.net_rate;
      let discountPercent = seqDisc.effective_discount_percent;
      let discountAmount = seqDisc.discount_amount;
      let taxableAmount = seqDisc.taxable_amount;

      if (
        isExcelImport &&
        line.exact_discount_amount !== undefined &&
        line.exact_discount_amount !== null &&
        line.exact_discount_amount !== '' &&
        Number.isFinite(Number(line.exact_discount_amount))
      ) {
        discountAmount = round2(Math.max(0, Math.min(grossAmount, Number(line.exact_discount_amount))));
        taxableAmount = round2(grossAmount - discountAmount);
        discountPercent = grossAmount > 0 ? round2((discountAmount / grossAmount) * 100) : 0;
        if (d1Input === 0 && d2Input === 0 && quantity > 0 && looseQuantity === 0) {
          netRate = round2(taxableAmount / quantity);
        }
      }

      const baseTaxCfg = useVarCustom
        ? resolveItemTaxConfig({
            tax_type: (variantRow?.tax_type ?? itemRow.tax_type) as string | undefined,
            tax_value: (variantRow?.tax_value ?? variantRow?.tax_percent ?? itemRow.tax_value ?? itemRow.tax_percent ?? 0) as number,
            tax_percent: (variantRow?.tax_percent ?? itemRow.tax_percent ?? 0) as number,
          })
        : resolveItemTaxConfig({
            tax_type: itemRow.tax_type as string | undefined,
            tax_value: (itemRow.tax_value ?? itemRow.tax_percent ?? 0) as number,
            tax_percent: (itemRow.tax_percent ?? 0) as number,
          });
      const resolvedLineTax = resolveItemTaxConfig({
        tax_type: line.tax_type !== undefined ? String(line.tax_type) : baseTaxCfg.tax_type,
        tax_value:
          line.tax_value !== undefined
            ? Number(line.tax_value)
            : line.tax_percent !== undefined
              ? Number(line.tax_percent)
              : baseTaxCfg.tax_value,
        tax_percent: line.tax_percent !== undefined ? Number(line.tax_percent) : baseTaxCfg.tax_percent,
      });
      const taxType = resolvedLineTax.tax_type;
      const taxValue = resolvedLineTax.tax_value;
      const taxPercent = resolvedLineTax.tax_percent;
      // CRITICAL TAX RULE: If Customer is Tax Exempted, SalesTax = 0. Otherwise calculate on ORIGINAL grossAmount BEFORE discounts.
      let taxAmount = isCustomerTaxExempt
        ? 0
        : calculateLineTax({
            grossAmount,
            quantity,
            looseQuantity,
            unitsPerPack: parsed.unitsPerPack,
            taxType,
            taxValue,
            taxPercent,
          });
      if (
        !isCustomerTaxExempt &&
        isExcelImport &&
        line.exact_tax_amount !== undefined &&
        line.exact_tax_amount !== null &&
        line.exact_tax_amount !== '' &&
        Number.isFinite(Number(line.exact_tax_amount))
      ) {
        taxAmount = round2(Math.max(0, Number(line.exact_tax_amount)));
      }
      const lineTotal = round2(grossAmount + taxAmount - discountAmount);

      // Resolve batch in inventory with strict variant_key isolation, FIFO & Expiry / Block validation
      const todayIso = getPakistanDateISO();
      let batchRow: Record<string, unknown> | undefined;
      if (batchWiseSales) {
        if (line.inventory_id) {
          batchRow = db
            .prepare('SELECT * FROM inventory WHERE id = ? AND item_id = ? AND COALESCE(variant_key, 0) = ?')
            .get(Number(line.inventory_id), itemId, variantKey) as Record<string, unknown> | undefined;
        }
        if (!batchRow && line.batch_number) {
          batchRow = db
            .prepare('SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?')
            .get(itemId, variantKey, String(line.batch_number).trim()) as Record<string, unknown> | undefined;
        }
        // Only block expired/blocked batch selection on positive sale lines (not on return lines)
        if (totalUnits > 0 && batchRow && (line.inventory_id || line.batch_number)) {
          if (Number(batchRow.is_blocked || 0) === 1) {
            throw new Error(
              `Row #${idx + 1} (${itemRow.item_name}): Batch "${batchRow.batch_number}" is Blocked (${batchRow.blocked_reason || 'Hold'}) and cannot be sold.`
            );
          }
          const expStr = String(batchRow.expiry_date || '').slice(0, 10);
          if (expStr && /^\d{4}-\d{2}-\d{2}$/.test(expStr) && expStr < todayIso) {
            throw new Error(
              `Row #${idx + 1} (${itemRow.item_name}): Batch "${batchRow.batch_number}" is Expired (${expStr}) and cannot be sold.`
            );
          }
        }
      }
      if (!batchRow) {
        if (totalUnits < 0) {
          // For returned items without a specific batch, pick any active batch for this item/variant (preferring non-expired)
          batchRow = db
            .prepare(`
              SELECT * FROM inventory
              WHERE item_id = ?
                AND COALESCE(variant_key, 0) = ?
                AND COALESCE(is_blocked, 0) = 0
              ORDER BY
                CASE WHEN expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?) THEN 0 ELSE 1 END,
                CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
                id DESC
              LIMIT 1
            `)
            .get(itemId, variantKey, todayIso) as Record<string, unknown> | undefined;
        } else {
          // Strict FIFO order within the item/variant scope
          batchRow = db
            .prepare(`
              SELECT * FROM inventory
              WHERE item_id = ?
                AND COALESCE(variant_key, 0) = ?
                AND COALESCE(is_blocked, 0) = 0
                AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?))
              ORDER BY
                CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
                COALESCE(NULLIF(purchase_date, ''), DATE(created_at)) ASC,
                CASE WHEN expiry_date IS NULL OR expiry_date = '' THEN '9999-12-31' ELSE expiry_date END ASC,
                id ASC
              LIMIT 1
            `)
            .get(itemId, variantKey, todayIso) as Record<string, unknown> | undefined;
        }
      }

      // Compute total eligible FIFO stock across all non-blocked, non-expired batches of this item/variant
      const itemTotalEligibleRow = db
        .prepare(`
          SELECT
            COALESCE(SUM(total_stock_units), 0) AS total_units,
            COALESCE(SUM(current_pack_qty), 0) AS total_packs
          FROM inventory
          WHERE item_id = ?
            AND COALESCE(variant_key, 0) = ?
            AND COALESCE(is_blocked, 0) = 0
            AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?))
        `)
        .get(itemId, variantKey, todayIso) as { total_units: number; total_packs: number } | undefined;

      const availableUnits = round2(Number(itemTotalEligibleRow?.total_units || 0));
      const availablePacks = round2(Number(itemTotalEligibleRow?.total_packs || 0));
      const batchCodePrefix = variantCode || String(itemRow.item_code);
      const batchNumber = String(
        batchRow?.batch_number || (batchWiseSales && line.batch_number) || `BATCH-${batchCodePrefix}-01`
      ).trim();
      const expiryDate = String(
        batchRow?.expiry_date || (batchWiseSales && line.expiry_date) || '2028-12-31'
      ).trim();

      if (status === 'completed' && !allowNegativeStock && totalUnits > 0 && totalUnits > availableUnits) {
        throw new Error(
          `Insufficient eligible FIFO stock for "${itemRow.item_name}${variantName ? ` (${variantName})` : ''}". Available Eligible: ${availablePacks} Packs (${availableUnits} Units), Requested: ${quantity} Sale + ${bonusQuantity} Bonus (${totalUnits} Units).`
        );
      }

      const defaultPurchaseCost = useVarCustom
        ? Number(variantRow?.purchase_price || itemRow.purchase_price || 0)
        : Number(itemRow.purchase_price || 0);

      // Preserve historical cost for lines on an already-completed invoice; otherwise compute
      // applicable cost at time of sale: Weighted Average Net Purchase Cost (with bonus & discounts)
      // for purchased items, or provisional Item Registration Pprice for never-purchased items.
      const lineCostKey = `${itemId}:${variantKey}`;
      const isEditingCompletedSale =
        Boolean(saleId && existingSaleRow && String(existingSaleRow.status || '').trim().toLowerCase() === 'completed');
      const clientSavedUnitCost = Number(line.saved_cost_price_per_unit || 0);
      const dbPreservedUnitCost = preservedCompletedLineCosts.get(lineCostKey) || 0;

      let costPricePerUnit = 0;
      if (isEditingCompletedSale && dbPreservedUnitCost > 0) {
        costPricePerUnit = round6(dbPreservedUnitCost);
      } else if (isEditingCompletedSale && Number.isFinite(clientSavedUnitCost) && clientSavedUnitCost > 0) {
        costPricePerUnit = round6(clientSavedUnitCost);
      } else {
        const wacMap = computeWeightedAvgPurchaseCosts(db, [itemId]);
        const wacEntry = wacMap.get(lineCostKey) || (variantKey !== 0 ? wacMap.get(`${itemId}:0`) : undefined);
        const resolved = resolveApplicablePackCost(wacEntry?.weightedAvgPackCost ?? null, defaultPurchaseCost);
        costPricePerUnit = resolved.hasValidCost
          ? round6(resolved.packCost / Math.max(1, parsed.unitsPerPack))
          : 0;
      }

      grossTotal = round2(grossTotal + grossAmount);
      itemDiscountTotal = round2(itemDiscountTotal + discountAmount);
      totalGst = isCustomerTaxExempt ? 0 : round2(totalGst + taxAmount);

      processedLines.push({
        itemId,
        variantId,
        variantKey,
        variantCode,
        variantName,
        inventoryId: batchRow ? Number(batchRow.id) : null,
        itemCode: String(itemRow.item_code),
        companyName: String(itemRow.company_name || ''),
        itemName: String(itemRow.item_name),
        packing: parsed.packing,
        unitsPerPack: parsed.unitsPerPack,
        stripsPerBox: parsed.stripsPerBox,
        batchNumber,
        expiryDate,
        availablePacks,
        availableUnits,
        quantity,
        bonusQuantity,
        unitPrice,
        discount1Percent,
        discount2Percent,
        netRate,
        discountPercent,
        discountAmount,
        looseQuantity,
        looseRate,
        totalUnits,
        costPricePerUnit,
        grossAmount,
        taxableAmount,
        taxType,
        taxValue,
        taxPercent,
        taxAmount,
        lineTotal,
        offerId: line.offer_id !== undefined ? (line.offer_id ? Number(line.offer_id) : null) : evalOffer.offer_id,
        offerName: line.offer_name !== undefined ? String(line.offer_name || '') : evalOffer.offer_name,
        offerDiscountPercent:
          line.offer_discount_percent !== undefined
            ? Number(line.offer_discount_percent)
            : evalOffer.offer_discount_percent,
        offerDiscountAmount:
          line.offer_discount_amount !== undefined
            ? Number(line.offer_discount_amount)
            : evalOffer.offer_discount_amount,
        partyDiscountId:
          line.party_discount_id !== undefined
            ? line.party_discount_id
              ? Number(line.party_discount_id)
              : null
            : evalOffer.party_discount_id,
        partyDiscountPercent:
          line.party_discount_percent !== undefined
            ? Number(line.party_discount_percent)
            : evalOffer.party_discount_percent,
        partyDiscountAmount:
          line.party_discount_amount !== undefined
            ? Number(line.party_discount_amount)
            : evalOffer.party_discount_amount,
        manualOverrideReason: String(line.manual_override_reason || ''),
        fifoBatchesJson: JSON.stringify(evalOffer.fifo_allocation.allocations || []),
        remarks: String(line.remarks || '').trim(),
      });
    }

    // Invoice-level discount (supports positive, negative return, and mixed invoices)
    const subtotalAfterItemDisc = round2(grossTotal - itemDiscountTotal);
    let invoiceDiscountPercent = round2(Math.max(0, Math.min(100, Number(body.invoice_discount_percent || 0))));
    let invoiceDiscountAmount = round2(Number(body.invoice_discount_amount || 0));

    if (invoiceDiscountPercent > 0 && invoiceDiscountAmount === 0) {
      invoiceDiscountAmount = round2((subtotalAfterItemDisc * invoiceDiscountPercent) / 100);
    } else if (invoiceDiscountAmount !== 0 && invoiceDiscountPercent === 0 && subtotalAfterItemDisc !== 0) {
      const clampedAbs = Math.min(Math.abs(subtotalAfterItemDisc), Math.abs(invoiceDiscountAmount));
      invoiceDiscountAmount = round2(subtotalAfterItemDisc >= 0 ? clampedAbs : -clampedAbs);
      invoiceDiscountPercent = round2((Math.abs(invoiceDiscountAmount) / Math.abs(subtotalAfterItemDisc)) * 100);
    }

    const totalDiscountAmount = round2(itemDiscountTotal + invoiceDiscountAmount);
    const taxableAmount = round2(grossTotal - totalDiscountAmount);

    // Advance Tax calculation (auto-enabled when advance_tax_settings.status is Active, matching Purchase logic)
    // PRIORITY RULE: If Customer is marked as Tax Exempted, SalesTax = 0, AdvanceTax = 0, TotalTax = 0.
    const taxSettings = db
      .prepare('SELECT * FROM advance_tax_settings ORDER BY id DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;

    const settingsActive = !taxSettings || String(taxSettings.status || 'Active') === 'Active';
    const advanceTaxApplicable = isCustomerTaxExempt
      ? 0
      : body.advance_tax_applicable !== undefined
      ? body.advance_tax_applicable
        ? 1
        : 0
      : body.is_excel_import === true
      ? Number(body.exact_advance_tax_amount || 0) > 0
        ? 1
        : 0
      : settingsActive
      ? 1
      : 0;
    const isTaxOverridden = isCustomerTaxExempt ? 0 : body.is_tax_overridden ? 1 : 0;
    const taxOverrideReason = body.tax_override_reason ? String(body.tax_override_reason).trim() : null;
    const taxOverrideAuthorizedBy = body.tax_override_authorized_by
      ? String(body.tax_override_authorized_by).trim()
      : null;

    let configuredRate = 0;
    if (!isCustomerTaxExempt && settingsActive) {
      if (customerFilerStatus === 'Filer') {
        configuredRate = round2(Number(taxSettings?.filer_rate ?? 0.5));
      } else if (customerFilerStatus === 'Non-Filer') {
        configuredRate = round2(Number(taxSettings?.non_filer_rate ?? 2.5));
      } else {
        configuredRate = 0;
      }
    }

    let advanceTaxRate = 0;
    if (!isCustomerTaxExempt && advanceTaxApplicable) {
      if (isTaxOverridden && body.advance_tax_rate !== undefined) {
        advanceTaxRate = round2(Math.max(0, Number(body.advance_tax_rate)));
      } else {
        advanceTaxRate = configuredRate;
      }
    }

    const taxBasis = String(taxSettings?.calculation_basis || 'taxable_plus_gst');
    let baseForAdvanceTax = round2(taxableAmount + totalGst);
    if (taxBasis === 'taxable_amount') baseForAdvanceTax = taxableAmount;
    else if (taxBasis === 'gross_amount') baseForAdvanceTax = grossTotal;

    let advanceTaxAmount =
      !isCustomerTaxExempt && advanceTaxApplicable
        ? round2((baseForAdvanceTax * advanceTaxRate) / 100)
        : 0;
    if (
      !isCustomerTaxExempt &&
      body.is_excel_import === true &&
      body.exact_advance_tax_amount !== undefined &&
      body.exact_advance_tax_amount !== null &&
      body.exact_advance_tax_amount !== '' &&
      Number.isFinite(Number(body.exact_advance_tax_amount)) &&
      Number(body.exact_advance_tax_amount) >= 0
    ) {
      advanceTaxAmount = round2(Math.max(0, Number(body.exact_advance_tax_amount)));
    }

    if (isCustomerTaxExempt) {
      totalGst = 0;
      advanceTaxRate = 0;
      advanceTaxAmount = 0;
    }

    const totalTaxAmount = isCustomerTaxExempt ? 0 : round2(totalGst + advanceTaxAmount);
    const netTotal = round2(taxableAmount + totalTaxAmount);

    // Customer previous balance before this invoice
    recalculateAccountBalance(customerAccountId);
    const freshCustomer = db
      .prepare('SELECT current_balance, current_balance_type FROM accounts WHERE id = ?')
      .get(customerAccountId) as { current_balance: number; current_balance_type: 'Debit' | 'Credit' };

    const previousCustomerBalance = round2(freshCustomer?.current_balance || 0);
    const previousBalanceType = freshCustomer?.current_balance_type || 'Debit';
    const signedPrevReceivable =
      previousBalanceType === 'Debit' ? previousCustomerBalance : -previousCustomerBalance;

    const totalReceivable = round2(signedPrevReceivable + netTotal);

    let paidAmount = round2(Math.max(0, Number(body.paid_amount || 0)));
    if (
      (paymentMode === 'Cash' || paymentMode === 'Bank') &&
      (body.paid_amount === undefined || body.paid_amount === null || body.paid_amount === '') &&
      netTotal > 0
    ) {
      paidAmount = netTotal;
    }

    const balanceAmount = round2(totalReceivable - paidAmount);

    let paymentAccountId: number | null = body.payment_account_id ? Number(body.payment_account_id) : null;
    if (paidAmount > 0 && !paymentAccountId) {
      paymentAccountId =
        paymentMode === 'Bank' ? getSystemAccountId('FIN-1021') : getSystemAccountId('FIN-1010');
    }

    // Allocate permanent invoice number ONLY when saving as a completed invoice,
    // after all validations have passed inside the atomic transaction.
    // Held and draft invoices never consume permanent SI numbers.
    // Editing an already-completed invoice strictly retains its original invoice number.
    let invoiceNumber: string;
    let allocatedPermanentNow = false;
    let registerImportedInvoiceNow = false;
    if (saleId && existingSaleRow) {
      const wasTempOrHeld = isTemporaryOrHeldInvoiceNumber(
        existingSaleRow.invoice_number,
        existingSaleRow.status
      );
      if (wasTempOrHeld && status === 'completed') {
        invoiceNumber = allocateNextInvoiceNumber('SALE', invoiceDate, saleId);
        bindInvoiceNumberRecordId(invoiceNumber, 'SALE', saleId);
        allocatedPermanentNow = true;
      } else if (wasTempOrHeld && (status === 'held' || status === 'draft')) {
        invoiceNumber = isTemporaryOrHeldInvoiceNumber(existingSaleRow.invoice_number, null)
          ? String(existingSaleRow.invoice_number)
          : generateTemporaryHeldInvoiceNumber('SALE', status === 'draft' ? 'draft' : 'held', invoiceDate);
      } else {
        invoiceNumber = String(existingSaleRow.invoice_number);
      }
    } else {
      if (status === 'held' || status === 'draft') {
        invoiceNumber = generateTemporaryHeldInvoiceNumber(
          'SALE',
          status === 'draft' ? 'draft' : 'held',
          invoiceDate
        );
      } else if (
        body.preserve_imported_invoice_number === true &&
        body.invoice_number &&
        String(body.invoice_number).trim()
      ) {
        const candidateInv = String(body.invoice_number).trim();
        const existingDup = db
          .prepare('SELECT id, invoice_number FROM sales WHERE UPPER(TRIM(invoice_number)) = UPPER(TRIM(?)) LIMIT 1')
          .get(candidateInv) as { id: number; invoice_number: string } | undefined;
        if (existingDup) {
          throw new Error(`Duplicate Invoice Number "${candidateInv}" already exists (Sale ID #${existingDup.id}).`);
        }
        invoiceNumber = candidateInv;
        registerImportedInvoiceNow = true;
      } else {
        invoiceNumber = allocateNextInvoiceNumber('SALE', invoiceDate);
        allocatedPermanentNow = true;
      }
    }

    let finalSaleId = saleId;

    if (saleId) {
      db.prepare(`
        UPDATE sales
        SET invoice_number = ?,
            invoice_date = ?,
            customer_account_id = ?,
            customer_name = ?,
            buyer_name = ?,
            customer_filer_status = ?,
            salesman_id = ?,
            salesman = ?,
            deliveryman_id = ?,
            deliveryman_name = ?,
            delivery_status = ?,
            delivery_date = ?,
            delivery_time = ?,
            delivery_notes = ?,
            delivery_charges = ?,
            delivery_completed_by = ?,
            delivery_completed_at = ?,
            invoice_type = ?,
            payment_mode = ?,
            payment_account_id = ?,
            gross_total = ?,
            item_discount_amount = ?,
            invoice_discount_percent = ?,
            invoice_discount_amount = ?,
            discount_override_by = ?,
            discount_override_reason = ?,
            discount_amount = ?,
            taxable_amount = ?,
            gst_amount = ?,
            advance_tax_applicable = ?,
            advance_tax_rate = ?,
            advance_tax_amount = ?,
            is_tax_overridden = ?,
            tax_override_reason = ?,
            tax_override_authorized_by = ?,
            tax_amount = ?,
            net_total = ?,
            previous_customer_balance = ?,
            previous_balance_type = ?,
            total_receivable = ?,
            paid_amount = ?,
            balance_amount = ?,
            allow_negative_stock = ?,
            journal_entry_id = NULL,
            payment_journal_entry_id = NULL,
            status = ?,
            remarks = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        invoiceNumber,
        invoiceDate,
        customerAccountId,
        customerName,
        buyerName,
        customerFilerStatus,
        salesmanId,
        salesman,
        deliverymanId,
        deliverymanName,
        deliveryStatus,
        deliveryDate,
        deliveryTime,
        deliveryNotes,
        deliveryCharges,
        deliveryCompletedBy,
        deliveryCompletedAt,
        invoiceType,
        paymentMode,
        paymentAccountId,
        grossTotal,
        itemDiscountTotal,
        invoiceDiscountPercent,
        invoiceDiscountAmount,
        body.discount_override_by ? String(body.discount_override_by) : null,
        body.discount_override_reason ? String(body.discount_override_reason) : null,
        totalDiscountAmount,
        taxableAmount,
        totalGst,
        advanceTaxApplicable,
        advanceTaxRate,
        advanceTaxAmount,
        isTaxOverridden,
        taxOverrideReason,
        taxOverrideAuthorizedBy,
        totalTaxAmount,
        netTotal,
        previousCustomerBalance,
        previousBalanceType,
        totalReceivable,
        paidAmount,
        balanceAmount,
        allowNegativeStock,
        status,
        body.remarks ? String(body.remarks) : '',
        saleId
      );

      db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
    } else {
      const insertSale = db.prepare(`
        INSERT INTO sales (
          invoice_number, invoice_date, customer_account_id, customer_name, buyer_name,
          customer_filer_status, salesman_id, salesman,
          deliveryman_id, deliveryman_name, delivery_status, delivery_date, delivery_time,
          delivery_notes, delivery_charges, delivery_completed_by, delivery_completed_at,
          invoice_type, payment_mode, payment_account_id,
          gross_total, item_discount_amount, invoice_discount_percent, invoice_discount_amount,
          discount_override_by, discount_override_reason, discount_amount, taxable_amount,
          gst_amount, advance_tax_applicable, advance_tax_rate, advance_tax_amount,
          is_tax_overridden, tax_override_reason, tax_override_authorized_by,
          tax_amount, net_total, previous_customer_balance, previous_balance_type,
          total_receivable, paid_amount, balance_amount, allow_negative_stock,
          status, remarks
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?
        )
      `);

      const resInsert = insertSale.run(
        invoiceNumber,
        invoiceDate,
        customerAccountId,
        customerName,
        buyerName,
        customerFilerStatus,
        salesmanId,
        salesman,
        deliverymanId,
        deliverymanName,
        deliveryStatus,
        deliveryDate,
        deliveryTime,
        deliveryNotes,
        deliveryCharges,
        deliveryCompletedBy,
        deliveryCompletedAt,
        invoiceType,
        paymentMode,
        paymentAccountId,
        grossTotal,
        itemDiscountTotal,
        invoiceDiscountPercent,
        invoiceDiscountAmount,
        body.discount_override_by ? String(body.discount_override_by) : null,
        body.discount_override_reason ? String(body.discount_override_reason) : null,
        totalDiscountAmount,
        taxableAmount,
        totalGst,
        advanceTaxApplicable,
        advanceTaxRate,
        advanceTaxAmount,
        isTaxOverridden,
        taxOverrideReason,
        taxOverrideAuthorizedBy,
        totalTaxAmount,
        netTotal,
        previousCustomerBalance,
        previousBalanceType,
        totalReceivable,
        paidAmount,
        balanceAmount,
        allowNegativeStock,
        status,
        body.remarks ? String(body.remarks) : ''
      );
      finalSaleId = Number(resInsert.lastInsertRowid);
      if (allocatedPermanentNow) {
        bindInvoiceNumberRecordId(invoiceNumber, 'SALE', finalSaleId);
      } else if (registerImportedInvoiceNow) {
        registerImportedInvoiceNumber('SALE', invoiceNumber, invoiceDate, finalSaleId);
      }
    }

    const insertLineStmt = db.prepare(`
      INSERT INTO sale_items (
        sale_id, item_id, inventory_id,
        variant_id, variant_code, variant_name,
        item_code, company_name, item_name,
        packing, units_per_pack, batch_number, expiry_date,
        available_stock_packs, available_stock_units,
        quantity, bonus_quantity, unit_price, discount_1_percent, discount_2_percent, net_rate, discount_percent, discount_amount,
        loose_quantity, loose_rate, total_units, cost_price_per_unit,
        gross_amount, taxable_amount, tax_type, tax_value, tax_percent, tax_amount, line_total,
        offer_id, offer_name, offer_discount_percent, offer_discount_amount,
        party_discount_id, party_discount_percent, party_discount_amount,
        manual_override_reason, fifo_batches_json, remarks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const todayIso = getPakistanDateISO();

    for (const pLine of processedLines) {
      let invId = pLine.inventoryId;
      let recordedBatchString = pLine.batchNumber;
      let recordedExpiryString = pLine.expiryDate;
      const fifoDedicatedSlices: Array<Record<string, unknown>> = [];

      if (status === 'completed') {
        const itemMinRow = db
          .prepare('SELECT minimum_stock FROM items WHERE id = ?')
          .get(pLine.itemId) as { minimum_stock: number } | undefined;
        const minStock = Number(itemMinRow?.minimum_stock || 0);

        if (pLine.totalUnits < 0) {
          // Item Return Row (negative quantity / loose_quantity -> increase stock)
          const returnUnitsAbs = round2(Math.abs(pLine.totalUnits));
          const returnPackEq = round2(returnUnitsAbs / pLine.unitsPerPack);

          let targetBatchRow: Record<string, unknown> | undefined;
          if (invId) {
            targetBatchRow = db
              .prepare('SELECT * FROM inventory WHERE id = ? AND item_id = ? AND COALESCE(variant_key, 0) = ?')
              .get(invId, pLine.itemId, pLine.variantKey) as Record<string, unknown> | undefined;
          }
          if (!targetBatchRow && pLine.batchNumber) {
            targetBatchRow = db
              .prepare('SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?')
              .get(pLine.itemId, pLine.variantKey, pLine.batchNumber) as Record<string, unknown> | undefined;
          }
          if (!targetBatchRow) {
            targetBatchRow = db
              .prepare(`
                SELECT * FROM inventory
                WHERE item_id = ?
                  AND COALESCE(variant_key, 0) = ?
                  AND COALESCE(is_blocked, 0) = 0
                ORDER BY
                  CASE WHEN expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?) THEN 0 ELSE 1 END,
                  CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
                  id DESC
                LIMIT 1
              `)
              .get(pLine.itemId, pLine.variantKey, todayIso) as Record<string, unknown> | undefined;
          }

          if (targetBatchRow) {
            const bId = Number(targetBatchRow.id);
            invId = bId;
            const prevSoldQty = round2(Number(targetBatchRow.sold_qty || 0));
            const prevDispatchedQty = round2(Number(targetBatchRow.dispatched_pack_qty || 0));
            const newSoldQty = round2(Math.max(0, prevSoldQty - returnPackEq));
            const newDispatchedQty = round2(Math.max(0, prevDispatchedQty - returnPackEq));
            const soldQtyDelta = round2(newSoldQty - prevSoldQty);
            const dispatchedQtyDelta = round2(newDispatchedQty - prevDispatchedQty);

            const bCurrentUnits = round2(Number(targetBatchRow.total_stock_units || 0));
            const newTotalUnits = round2(bCurrentUnits + returnUnitsAbs);
            const newPackQty = round2(newTotalUnits / pLine.unitsPerPack);
            const newStripQty = round2(newPackQty * pLine.stripsPerBox);
            const newLooseQty = round2(newTotalUnits % pLine.unitsPerPack);
            const batchStatus = computeBatchStatus(
              newPackQty,
              String(targetBatchRow.expiry_date || pLine.expiryDate),
              minStock
            );

            db.prepare(`
              UPDATE inventory
              SET sold_qty = ?,
                  dispatched_pack_qty = ?,
                  current_pack_qty = ?,
                  current_strip_qty = ?,
                  current_loose_qty = ?,
                  total_stock_units = ?,
                  status = ?,
                  batch_status = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(
              newSoldQty,
              newDispatchedQty,
              newPackQty,
              newStripQty,
              newLooseQty,
              newTotalUnits,
              batchStatus,
              newPackQty <= 0 ? 'Out of Stock' : 'Active',
              bId
            );

            const bNo = String(targetBatchRow.batch_number || pLine.batchNumber);
            const bExp = String(targetBatchRow.expiry_date || pLine.expiryDate);
            recordedBatchString = bNo;
            if (bExp) recordedExpiryString = bExp;

            fifoDedicatedSlices.push({
              inventory_id: bId,
              batch_number: bNo,
              expiry_date: bExp,
              allocated_packs: round2(-returnPackEq),
              allocated_units: pLine.totalUnits,
              sold_qty_delta: soldQtyDelta,
              dispatched_qty_delta: dispatchedQtyDelta,
              remaining_after_packs: newPackQty,
            });

            recordBatchStockMovement({
              movementDate: invoiceDate,
              itemId: pLine.itemId,
              variantId: pLine.variantId,
              variantCode: pLine.variantCode,
              variantName: pLine.variantName,
              itemCode: pLine.itemCode,
              itemName: pLine.itemName,
              companyName: pLine.companyName,
              inventoryId: bId,
              batchNumber: bNo,
              expiryDate: bExp,
              purchaseDate: String(targetBatchRow.purchase_date || ''),
              movementType: 'RETURN_IN_SALEABLE',
              referenceType: 'SALE_INVOICE',
              referenceId: finalSaleId,
              referenceNumber: invoiceNumber,
              partyAccountId: customerAccountId,
              partyName: customerName,
              salesmanId,
              salesmanName: salesman,
              townName: String(customer.town_name || customer.city || ''),
              quantityPacks: returnPackEq,
              bonusPacks: 0,
              totalUnits: returnUnitsAbs,
              purchaseRate: Number(targetBatchRow.pack_cost || targetBatchRow.cost_price || 0),
              tradePrice: pLine.unitPrice,
              balanceAfterPacks: newPackQty,
              remarks: `Item Return on Sales Invoice ${invoiceNumber}${pLine.variantName ? ` (${pLine.variantName})` : ''}`,
              performedBy: String(body.created_by || 'Super Admin'),
            });
          } else {
            // No batch existed yet for this item/variant -> create a positive batch from the returned units
            const newTotalUnits = returnUnitsAbs;
            const newPackQty = round2(newTotalUnits / pLine.unitsPerPack);
            const newStripQty = round2(newPackQty * pLine.stripsPerBox);
            const newLooseQty = round2(newTotalUnits % pLine.unitsPerPack);
            const batchStatus = computeBatchStatus(newPackQty, pLine.expiryDate, minStock);

            const newInv = db.prepare(`
              INSERT INTO inventory (
                item_id, variant_id, variant_key, batch_number, manufacturing_date, expiry_date,
                packing, strips_per_box, units_per_strip, units_per_pack,
                cost_price, trade_price, wholesale_price, retail_price,
                pack_cost, pack_retail, purchased_qty, bonus_qty, returned_qty, sold_qty,
                current_pack_qty, current_strip_qty, current_loose_qty, total_stock_units,
                status, batch_status
              ) VALUES (?, ?, ?, ?, '2025-06-01', ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)
            `).run(
              pLine.itemId,
              pLine.variantId,
              pLine.variantKey,
              pLine.batchNumber,
              pLine.expiryDate,
              pLine.packing,
              pLine.stripsPerBox,
              Math.max(1, Math.round(pLine.unitsPerPack / pLine.stripsPerBox)),
              pLine.unitsPerPack,
              pLine.costPricePerUnit,
              pLine.unitPrice,
              round2(pLine.costPricePerUnit * pLine.unitsPerPack),
              pLine.unitPrice,
              newPackQty,
              newStripQty,
              newLooseQty,
              newTotalUnits,
              batchStatus,
              newPackQty <= 0 ? 'Out of Stock' : 'Active'
            );
            const newBatchId = Number(newInv.lastInsertRowid);
            invId = newBatchId;

            fifoDedicatedSlices.push({
              inventory_id: newBatchId,
              batch_number: pLine.batchNumber,
              expiry_date: pLine.expiryDate,
              allocated_packs: round2(-returnPackEq),
              allocated_units: pLine.totalUnits,
              sold_qty_delta: 0,
              dispatched_qty_delta: 0,
              remaining_after_packs: newPackQty,
            });

            recordBatchStockMovement({
              movementDate: invoiceDate,
              itemId: pLine.itemId,
              variantId: pLine.variantId,
              variantCode: pLine.variantCode,
              variantName: pLine.variantName,
              itemCode: pLine.itemCode,
              itemName: pLine.itemName,
              companyName: pLine.companyName,
              inventoryId: newBatchId,
              batchNumber: pLine.batchNumber,
              expiryDate: pLine.expiryDate,
              purchaseDate: invoiceDate,
              movementType: 'RETURN_IN_SALEABLE',
              referenceType: 'SALE_INVOICE',
              referenceId: finalSaleId,
              referenceNumber: invoiceNumber,
              partyAccountId: customerAccountId,
              partyName: customerName,
              salesmanId,
              salesmanName: salesman,
              townName: String(customer.town_name || customer.city || ''),
              quantityPacks: returnPackEq,
              bonusPacks: 0,
              totalUnits: returnUnitsAbs,
              purchaseRate: round2(pLine.costPricePerUnit * pLine.unitsPerPack),
              tradePrice: pLine.unitPrice,
              balanceAfterPacks: newPackQty,
              remarks: `Item Return on Sales Invoice ${invoiceNumber}${pLine.variantName ? ` (${pLine.variantName})` : ''}`,
              performedBy: String(body.created_by || 'Super Admin'),
            });
          }
        } else if (pLine.totalUnits > 0) {
          // Normal Positive Sale Row (pLine.totalUnits > 0 -> deduct stock across FIFO batches)
          const allEligibleBatches = db
            .prepare(`
              SELECT * FROM inventory
              WHERE item_id = ?
                AND COALESCE(variant_key, 0) = ?
                AND COALESCE(is_blocked, 0) = 0
                AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?))
              ORDER BY
                CASE WHEN id = ? THEN 0 ELSE 1 END,
                CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
                COALESCE(NULLIF(purchase_date, ''), DATE(created_at)) ASC,
                CASE WHEN expiry_date IS NULL OR expiry_date = '' THEN '9999-12-31' ELSE expiry_date END ASC,
                id ASC
            `)
            .all(pLine.itemId, pLine.variantKey, todayIso, invId || -1) as Array<Record<string, unknown>>;

          if (allEligibleBatches.length > 0) {
            let remainingUnitsToDeduct = pLine.totalUnits;
            invId = Number(allEligibleBatches[0].id);
            const usedBatchNames: string[] = [];
            const usedExpiries: string[] = [];

            for (let bIdx = 0; bIdx < allEligibleBatches.length; bIdx++) {
              if (remainingUnitsToDeduct <= 0) break;
              const bRow = allEligibleBatches[bIdx];
              const bId = Number(bRow.id);
              const bCurrentUnits = round2(Number(bRow.total_stock_units || 0));
              const isLastBatch = bIdx === allEligibleBatches.length - 1;

              let unitsFromThisBatch = 0;
              if (bCurrentUnits >= remainingUnitsToDeduct) {
                unitsFromThisBatch = remainingUnitsToDeduct;
              } else if (bCurrentUnits > 0 && !isLastBatch) {
                unitsFromThisBatch = bCurrentUnits;
              } else if (isLastBatch && allowNegativeStock) {
                unitsFromThisBatch = remainingUnitsToDeduct;
              }

              if (unitsFromThisBatch > 0) {
                remainingUnitsToDeduct = round2(remainingUnitsToDeduct - unitsFromThisBatch);
                const packSoldEq = round2(unitsFromThisBatch / pLine.unitsPerPack);
                const newSoldQty = round2(Number(bRow.sold_qty || 0) + packSoldEq);
                const newDispatchedQty = round2(Number(bRow.dispatched_pack_qty || 0) + packSoldEq);
                const newTotalUnits = round2(bCurrentUnits - unitsFromThisBatch);
                const newPackQty = round2(newTotalUnits / pLine.unitsPerPack);
                const newStripQty = round2(newPackQty * pLine.stripsPerBox);
                const newLooseQty = round2(newTotalUnits % pLine.unitsPerPack);
                const batchStatus = computeBatchStatus(
                  newPackQty,
                  String(bRow.expiry_date || pLine.expiryDate),
                  minStock
                );

                db.prepare(`
                  UPDATE inventory
                  SET sold_qty = ?,
                      dispatched_pack_qty = ?,
                      current_pack_qty = ?,
                      current_strip_qty = ?,
                      current_loose_qty = ?,
                      total_stock_units = ?,
                      status = ?,
                      batch_status = ?,
                      updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?
                `).run(
                  newSoldQty,
                  newDispatchedQty,
                  newPackQty,
                  newStripQty,
                  newLooseQty,
                  newTotalUnits,
                  batchStatus,
                  newPackQty <= 0 ? 'Out of Stock' : 'Active',
                  bId
                );

                const bNo = String(bRow.batch_number || pLine.batchNumber);
                const bExp = String(bRow.expiry_date || pLine.expiryDate);
                usedBatchNames.push(bNo);
                if (bExp) usedExpiries.push(bExp);

                fifoDedicatedSlices.push({
                  inventory_id: bId,
                  batch_number: bNo,
                  expiry_date: bExp,
                  allocated_packs: packSoldEq,
                  allocated_units: unitsFromThisBatch,
                  sold_qty_delta: packSoldEq,
                  dispatched_qty_delta: packSoldEq,
                  remaining_after_packs: newPackQty,
                });

                recordBatchStockMovement({
                  movementDate: invoiceDate,
                  itemId: pLine.itemId,
                  variantId: pLine.variantId,
                  variantCode: pLine.variantCode,
                  variantName: pLine.variantName,
                  itemCode: pLine.itemCode,
                  itemName: pLine.itemName,
                  companyName: pLine.companyName,
                  inventoryId: bId,
                  batchNumber: bNo,
                  expiryDate: bExp,
                  purchaseDate: String(bRow.purchase_date || ''),
                  movementType: 'COUNTER_SALE_OUT',
                  referenceType: 'SALE_INVOICE',
                  referenceId: finalSaleId,
                  referenceNumber: invoiceNumber,
                  partyAccountId: customerAccountId,
                  partyName: customerName,
                  salesmanId,
                  salesmanName: salesman,
                  townName: String(customer.town_name || customer.city || ''),
                  quantityPacks: packSoldEq,
                  bonusPacks: usedBatchNames.length === 1 ? pLine.bonusQuantity : 0,
                  totalUnits: unitsFromThisBatch,
                  purchaseRate: Number(bRow.pack_cost || bRow.cost_price || 0),
                  tradePrice: pLine.unitPrice,
                  balanceAfterPacks: newPackQty,
                  remarks: `Sales Invoice ${invoiceNumber}${pLine.variantName ? ` (${pLine.variantName})` : ''}`,
                  performedBy: String(body.created_by || 'Super Admin'),
                });
              }
            }

            if (usedBatchNames.length > 0) {
              recordedBatchString = usedBatchNames.join(', ');
            }
            if (usedExpiries.length > 0) {
              recordedExpiryString = usedExpiries[0];
            }
          } else if (allowNegativeStock) {
            // Create negative batch record if administrator authorized negative stock and no batch existed
            const packSoldEquivalent = round2(pLine.totalUnits / pLine.unitsPerPack);
            const negTotalUnits = round2(-pLine.totalUnits);
            const negPackQty = round2(negTotalUnits / pLine.unitsPerPack);
            const negStripQty = round2(negPackQty * pLine.stripsPerBox);
            const negLooseQty = round2(negTotalUnits % pLine.unitsPerPack);

            const newInv = db.prepare(`
              INSERT INTO inventory (
                item_id, variant_id, variant_key, batch_number, manufacturing_date, expiry_date,
                packing, strips_per_box, units_per_strip, units_per_pack,
                cost_price, trade_price, wholesale_price, retail_price,
                pack_cost, pack_retail, purchased_qty, bonus_qty, returned_qty, sold_qty,
                current_pack_qty, current_strip_qty, current_loose_qty, total_stock_units,
                status
              ) VALUES (?, ?, ?, ?, '2025-06-01', ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, 'out_of_stock')
            `).run(
              pLine.itemId,
              pLine.variantId,
              pLine.variantKey,
              pLine.batchNumber,
              pLine.expiryDate,
              pLine.packing,
              pLine.stripsPerBox,
              Math.max(1, Math.round(pLine.unitsPerPack / pLine.stripsPerBox)),
              pLine.unitsPerPack,
              pLine.costPricePerUnit,
              pLine.unitPrice,
              round2(pLine.costPricePerUnit * pLine.unitsPerPack),
              pLine.unitPrice,
              packSoldEquivalent,
              negPackQty,
              negStripQty,
              negLooseQty,
              negTotalUnits
            );
            const newBatchId = Number(newInv.lastInsertRowid);
            invId = newBatchId;
            fifoDedicatedSlices.push({
              inventory_id: newBatchId,
              batch_number: pLine.batchNumber,
              expiry_date: pLine.expiryDate,
              allocated_packs: packSoldEquivalent,
              allocated_units: pLine.totalUnits,
              sold_qty_delta: packSoldEquivalent,
              dispatched_qty_delta: 0,
              remaining_after_packs: negPackQty,
            });
          }
        }
      }

      insertLineStmt.run(
        finalSaleId,
        pLine.itemId,
        invId,
        pLine.variantId || null,
        pLine.variantCode || null,
        pLine.variantName || null,
        pLine.itemCode,
        pLine.companyName,
        pLine.itemName,
        pLine.packing,
        pLine.unitsPerPack,
        recordedBatchString,
        recordedExpiryString,
        pLine.availablePacks,
        pLine.availableUnits,
        pLine.quantity,
        pLine.bonusQuantity,
        pLine.unitPrice,
        pLine.discount1Percent,
        pLine.discount2Percent,
        pLine.netRate,
        pLine.discountPercent,
        pLine.discountAmount,
        pLine.looseQuantity,
        pLine.looseRate,
        pLine.totalUnits,
        pLine.costPricePerUnit,
        pLine.grossAmount,
        pLine.taxableAmount,
        pLine.taxType,
        pLine.taxValue,
        pLine.taxPercent,
        pLine.taxAmount,
        pLine.lineTotal,
        pLine.offerId,
        pLine.offerName,
        pLine.offerDiscountPercent,
        pLine.offerDiscountAmount,
        pLine.partyDiscountId,
        pLine.partyDiscountPercent,
        pLine.partyDiscountAmount,
        pLine.manualOverrideReason,
        fifoDedicatedSlices.length > 0 ? JSON.stringify(fifoDedicatedSlices) : pLine.fifoBatchesJson,
        pLine.remarks || ''
      );
    }

    // Post Double-Entry Accounting if completed (supports positive sales, negative returns, and mixed invoices)
    const totalCostOfGoodsSold = round2(
      processedLines.reduce((sum, l) => sum + l.totalUnits * l.costPricePerUnit, 0)
    );

    if (
      status === 'completed' &&
      (netTotal !== 0 || grossTotal !== 0 || totalCostOfGoodsSold !== 0 || paidAmount > 0)
    ) {
      // Defensive idempotency: ensure no prior JE exists for finalSaleId before posting
      cleanupSaleJournalEntries(finalSaleId!);
      const salesIncomeAccountId = getSystemAccountId('INC-4010');
      const salesReturnAccountId = getSystemAccountId('SAL-4015');
      const salesDiscountAccountId = getSystemAccountId('DIS-5015');
      const gstPayableAccountId = getSystemAccountId('TAX-2045');
      const advTaxPayableAccountId = getSystemAccountId('TAX-2040');
      const cogsAccountId = getSystemAccountId('EXP-5005');
      const inventoryAssetAccountId = getSystemAccountId('INV-1030');

      const salesRevenueBase = round2(totalDiscountAmount !== 0 ? grossTotal : taxableAmount);

      interface PendingJeLine {
        accountId: number;
        ledgerType: string;
        debit: number;
        credit: number;
        narration: string;
      }
      const pendingLines: PendingJeLine[] = [];

      // 1. Customer Account for Net Invoice Amount (Debit if > 0, Credit if < 0)
      if (netTotal > 0) {
        pendingLines.push({
          accountId: customerAccountId,
          ledgerType: 'customer',
          debit: netTotal,
          credit: 0,
          narration: `Sales Invoice ${invoiceNumber} receivable from ${customerName}`,
        });
      } else if (netTotal < 0) {
        pendingLines.push({
          accountId: customerAccountId,
          ledgerType: 'customer',
          debit: 0,
          credit: Math.abs(netTotal),
          narration: `Sales Return / Credit adjustment on Invoice ${invoiceNumber} for ${customerName}`,
        });
      }

      // 2. Sales Discount Allowed (Debit if > 0, Credit reversal if < 0)
      if (totalDiscountAmount > 0) {
        pendingLines.push({
          accountId: salesDiscountAccountId,
          ledgerType: 'general',
          debit: totalDiscountAmount,
          credit: 0,
          narration: `Discount allowed on Sales Invoice ${invoiceNumber}`,
        });
      } else if (totalDiscountAmount < 0) {
        pendingLines.push({
          accountId: salesDiscountAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: Math.abs(totalDiscountAmount),
          narration: `Discount reversed on Sales Return Invoice ${invoiceNumber}`,
        });
      }

      // 3. Medicine Sales Income / Sales Return Account
      if (salesRevenueBase > 0) {
        pendingLines.push({
          accountId: salesIncomeAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: salesRevenueBase,
          narration: `Medicine Sales Income on ${invoiceNumber}`,
        });
      } else if (salesRevenueBase < 0) {
        pendingLines.push({
          accountId: salesReturnAccountId,
          ledgerType: 'general',
          debit: Math.abs(salesRevenueBase),
          credit: 0,
          narration: `Medicine Sales Return on ${invoiceNumber}`,
        });
      }

      // 4. GST Payable (Credit if > 0, Debit if < 0)
      if (totalGst > 0) {
        pendingLines.push({
          accountId: gstPayableAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: totalGst,
          narration: `Output GST collected on ${invoiceNumber}`,
        });
      } else if (totalGst < 0) {
        pendingLines.push({
          accountId: gstPayableAccountId,
          ledgerType: 'general',
          debit: Math.abs(totalGst),
          credit: 0,
          narration: `Output GST reversed on Return Invoice ${invoiceNumber}`,
        });
      }

      // 5. Advance Tax Collected (Credit if > 0, Debit if < 0)
      if (advanceTaxAmount > 0) {
        pendingLines.push({
          accountId: advTaxPayableAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: advanceTaxAmount,
          narration: `Advance Tax (${advanceTaxRate}%) collected on ${invoiceNumber}`,
        });
      } else if (advanceTaxAmount < 0) {
        pendingLines.push({
          accountId: advTaxPayableAccountId,
          ledgerType: 'general',
          debit: Math.abs(advanceTaxAmount),
          credit: 0,
          narration: `Advance Tax (${advanceTaxRate}%) reversed on ${invoiceNumber}`,
        });
      }

      // 6. Cost of Goods Sold (EXP-5005) & Inventory Asset (INV-1030)
      if (totalCostOfGoodsSold > 0) {
        pendingLines.push({
          accountId: cogsAccountId,
          ledgerType: 'general',
          debit: totalCostOfGoodsSold,
          credit: 0,
          narration: `Cost of Goods Sold (Weighted-Avg Batch Cost) on ${invoiceNumber}`,
        });
        pendingLines.push({
          accountId: inventoryAssetAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: totalCostOfGoodsSold,
          narration: `Inventory Stock Reduction on ${invoiceNumber}`,
        });
      } else if (totalCostOfGoodsSold < 0) {
        const absCogs = Math.abs(totalCostOfGoodsSold);
        pendingLines.push({
          accountId: inventoryAssetAccountId,
          ledgerType: 'general',
          debit: absCogs,
          credit: 0,
          narration: `Inventory Stock Restored on Return Invoice ${invoiceNumber}`,
        });
        pendingLines.push({
          accountId: cogsAccountId,
          ledgerType: 'general',
          debit: 0,
          credit: absCogs,
          narration: `COGS Reversal on Return Invoice ${invoiceNumber}`,
        });
      }

      const insertJeLine = db.prepare(`
        INSERT INTO journal_entry_lines (
          journal_entry_id, account_id, ledger_type, debit_amount, credit_amount, narration
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      const affectedAccounts = new Set<number>([customerAccountId]);
      let journalEntryId: number | null = null;

      if (pendingLines.length > 0) {
        const jeTotalDebit = round2(pendingLines.reduce((s, l) => s + l.debit, 0));
        const jeTotalCredit = round2(pendingLines.reduce((s, l) => s + l.credit, 0));
        const jeNumber = getNextJournalNumber('JE-SAL');
        const jeRes = db.prepare(`
          INSERT INTO journal_entries (
            entry_number, entry_date, reference_type, reference_id, description,
            total_debit, total_credit, is_balanced, status
          ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, 1, 'posted')
        `).run(
          jeNumber,
          invoiceDate,
          finalSaleId,
          `Sales Invoice ${invoiceNumber} (${invoiceType} - ${customerName})`,
          jeTotalDebit,
          jeTotalCredit
        );
        journalEntryId = Number(jeRes.lastInsertRowid);

        for (const pl of pendingLines) {
          insertJeLine.run(
            journalEntryId,
            pl.accountId,
            pl.ledgerType,
            pl.debit,
            pl.credit,
            pl.narration
          );
          affectedAccounts.add(pl.accountId);
        }
      }

      let paymentJournalEntryId: number | null = null;
      if (paidAmount > 0 && paymentAccountId) {
        const payJeNumber = getNextJournalNumber('JE-SRC');
        const payJeRes = db.prepare(`
          INSERT INTO journal_entries (
            entry_number, entry_date, reference_type, reference_id, description,
            total_debit, total_credit, is_balanced, status
          ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, 1, 'posted')
        `).run(
          payJeNumber,
          invoiceDate,
          finalSaleId,
          `Receipt against Sales Invoice ${invoiceNumber} (${paymentMode})`,
          paidAmount,
          paidAmount
        );
        paymentJournalEntryId = Number(payJeRes.lastInsertRowid);

        // Debit Cash / Bank Account
        insertJeLine.run(
          paymentJournalEntryId,
          paymentAccountId,
          'general',
          paidAmount,
          0,
          `Payment received against ${invoiceNumber} (${paymentMode})`
        );

        // Credit Customer Account
        insertJeLine.run(
          paymentJournalEntryId,
          customerAccountId,
          'customer',
          0,
          paidAmount,
          `Payment received from ${customerName} against ${invoiceNumber}`
        );
        affectedAccounts.add(paymentAccountId);
      }

      db.prepare(`
        UPDATE sales
        SET journal_entry_id = ?, payment_journal_entry_id = ?
        WHERE id = ?
      `).run(journalEntryId, paymentJournalEntryId, finalSaleId);

      // Recalculate balances of all affected accounts
      for (const accId of affectedAccounts) {
        recalculateAccountBalance(accId);
      }
    } else {
      // Held, draft, or zero-effect invoices must never retain any journal entries
      cleanupSaleJournalEntries(finalSaleId!);
    }

    return finalSaleId!;
  });

  return tx();
}

/**
 * POST /api/sales
 * Create a new Sales Invoice (completed, held, or draft) with idempotent client_request_id protection
 */
salesRouter.post('/', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const body = req.body || {};
    const clientRequestId = body.client_request_id ? String(body.client_request_id).trim() : '';

    // Prevent duplicate invoice posting on network retry
    if (clientRequestId) {
      const existingByReqId = db
        .prepare('SELECT * FROM sales WHERE client_request_id = ? LIMIT 1')
        .get(clientRequestId) as Record<string, unknown> | undefined;
      if (existingByReqId) {
        const existingItems = db
          .prepare('SELECT * FROM sale_items WHERE sale_id = ?')
          .all(existingByReqId.id);
        const cloudSync = getCloudSyncResponseMeta(clientRequestId);
        return res.status(200).json({
          success: true,
          idempotentDuplicatePrevented: true,
          message: 'Sales invoice was already confirmed and saved.',
          cloudSync,
          sync_status: cloudSync.status,
          data: { ...existingByReqId, items: existingItems, sync_status: cloudSync.status },
        });
      }
    }

    const targetSaleDate = String(body.invoice_date || getPakistanDateISO()).slice(0, 10);
    assertPeriodOpen(targetSaleDate, 'create a sales invoice');

    const username = req.user?.username || 'Super Admin';
    const saleId = processSaleUpsert(null, body);

    db.prepare(
      'UPDATE sales SET created_by = ?, updated_by = ?, client_request_id = ? WHERE id = ?'
    ).run(username, username, clientRequestId || null, saleId);

    const created = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId) as Record<string, unknown>;
    const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);

    db.prepare(
      `
      INSERT INTO auth_audit_logs (user_id, username, action, status, ip_address, details)
      VALUES (?, ?, 'SALE_INVOICE_CREATED', 'SUCCESS', ?, ?)
    `
    ).run(
      req.user?.id || null,
      username,
      req.ip || '',
      `Created Sales Invoice ${created.invoice_number} (Status: ${created.status}, Net: Rs. ${created.net_total})`
    );

    const cloudSync = recordCloudMutationCommittedInRoute(res, 'POST', '/api/sales', {
      tableName: 'sales',
      recordId: String(saleId),
      clientTxId: clientRequestId || String(created.client_request_id || ''),
    });

    return res.status(201).json({
      success: true,
      message: 'Sales invoice saved successfully.',
      cloudSync,
      sync_status: cloudSync.status,
      data: { ...created, items, sync_status: cloudSync.status },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logSystemError({
      module: 'sales',
      operation: 'POST /api/sales',
      userMessage: msg,
      username: req.user?.username,
    });
    return res.status(400).json({ success: false, error: msg });
  }
});

/**
 * PUT /api/sales/:id
 * Update an existing Sales Invoice (resume held/draft; protect posted completed invoices from unauthorized editing)
 */
salesRouter.put('/:id', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const saleId = Number(req.params.id);
    const existing = db
      .prepare('SELECT * FROM sales WHERE id = ?')
      .get(saleId) as Record<string, unknown> | undefined;

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sales invoice not found.' });
    }

    const existingStatus = String(existing.status || '').trim().toLowerCase();
    if (existingStatus === 'cancelled') {
      return res.status(400).json({
        success: false,
        error: 'Cancelled invoices are permanently locked and cannot be edited.',
      });
    }

    const reqClientId = req.body?.client_request_id ? String(req.body.client_request_id).trim() : '';
    const isFromHoldConversion = Boolean(req.body?.from_hold_conversion);
    if (
      existingStatus === 'completed' &&
      (isFromHoldConversion || (reqClientId && existing.client_request_id === reqClientId))
    ) {
      return res.status(409).json({
        success: false,
        alreadyPosted: true,
        error: `Held invoice "${existing.invoice_number}" has already been posted and cannot be posted twice.`,
      });
    }

    // Protect posted (completed) invoices from unauthorized editing or reverting to held/draft
    if (existingStatus === 'completed') {
      if (isHeldOrDraftStatus(req.body?.status)) {
        return res.status(400).json({
          success: false,
          error: 'A posted Sales Invoice cannot be downgraded back to Hold or Draft. Use Sales Return or Cancel instead.',
        });
      }
      const role = req.user?.role || '';
      if (role !== 'Super Admin' && role !== 'Administrator') {
        return res.status(403).json({
          success: false,
          error:
            'Posted invoices cannot be modified by non-administrative staff. Please use Sales Return or contact a Super Admin.',
        });
      }
      triggerPreChangeBackupIfEnabled(
        `Modify Posted Sales Invoice ${existing.invoice_number}`,
        req.user?.username || 'Administrator'
      );
    }

    assertPeriodOpen(String(existing.invoice_date || ''), 'edit an existing sales invoice');
    if (req.body?.invoice_date) {
      assertPeriodOpen(String(req.body.invoice_date), 'move a sales invoice into a closed period');
    }

    const username = req.user?.username || 'Super Admin';
    const updateTx = db.transaction(() => {
      processSaleUpsert(saleId, req.body || {});
      db.prepare('UPDATE sales SET updated_by = ?, client_request_id = COALESCE(?, client_request_id) WHERE id = ?').run(
        username,
        reqClientId || null,
        saleId
      );
    });
    updateTx();

    const updated = db
      .prepare(`
        SELECT s.*, COALESCE(NULLIF(TRIM(s.customer_name), ''), a.account_name, 'Walk-in Cash Customer') as customer_name
        FROM sales s
        LEFT JOIN accounts a ON s.customer_account_id = a.id
        WHERE s.id = ?
      `)
      .get(saleId) as Record<string, unknown>;
    const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);

    db.prepare(
      `
      INSERT INTO auth_audit_logs (user_id, username, action, status, ip_address, details)
      VALUES (?, ?, 'SALE_INVOICE_UPDATED', 'SUCCESS', ?, ?)
    `
    ).run(
      req.user?.id || null,
      username,
      req.ip || '',
      `Updated Sales Invoice ${updated.invoice_number} (Status: ${updated.status}, Net: Rs. ${updated.net_total})`
    );

    const cloudSync = recordCloudMutationCommittedInRoute(res, 'PUT', `/api/sales/${saleId}`, {
      tableName: 'sales',
      recordId: String(saleId),
      clientTxId: reqClientId || String(updated.client_request_id || ''),
    });

    return res.json({
      success: true,
      message: 'Sales invoice updated successfully.',
      cloudSync,
      sync_status: cloudSync.status,
      data: { ...updated, items, sync_status: cloudSync.status },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logSystemError({
      module: 'sales',
      operation: `PUT /api/sales/${req.params.id}`,
      userMessage: msg,
      username: req.user?.username,
    });
    return res.status(400).json({ success: false, error: msg });
  }
});

/**
 * DELETE /api/sales/:id & POST /api/sales/:id/cancel
 * Discard a draft/held invoice or cancel a completed invoice with full stock & accounting reversal (never physically deletes posted invoices)
 */
function handleCancelOrDeleteSale(req: Request, res: Response) {
  try {
    const db = getDatabase();
    const saleId = Number(req.params.id);
    const existing = db
      .prepare('SELECT * FROM sales WHERE id = ?')
      .get(saleId) as Record<string, unknown> | undefined;

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sales invoice not found.' });
    }

    if (existing.status === 'cancelled') {
      return res.status(400).json({
        success: false,
        error: 'This sales invoice is already cancelled.',
      });
    }

    assertPeriodOpen(String(existing.invoice_date || ''), 'cancel or delete a sales invoice');

    const username = req.user?.username || 'Super Admin';
    const cancelReason = req.body?.cancel_reason
      ? String(req.body.cancel_reason).trim()
      : 'Cancelled by authorized administrator with full stock & GL reversal';

    if (existing.status === 'completed') {
      const role = req.user?.role || '';
      if (role !== 'Super Admin' && role !== 'Administrator') {
        return res.status(403).json({
          success: false,
          error: 'Only Super Admin or Administrator can cancel a posted Sales Invoice.',
        });
      }
      triggerPreChangeBackupIfEnabled(`Cancel Sales Invoice ${existing.invoice_number}`, username);
    }

    const tx = db.transaction(() => {
      if (existing.status === 'completed') {
        revertCompletedSaleEffects(saleId);
        db.prepare(
          `
          UPDATE sales
          SET status = 'cancelled',
              cancelled_by = ?,
              cancelled_at = CURRENT_TIMESTAMP,
              cancel_reason = ?,
              updated_by = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `
        ).run(username, cancelReason, username, saleId);

        db.prepare(
          `
          INSERT INTO auth_audit_logs (user_id, username, action, status, ip_address, details)
          VALUES (?, ?, 'SALE_INVOICE_CANCELLED', 'WARNING', ?, ?)
        `
        ).run(
          req.user?.id || null,
          username,
          req.ip || '',
          `Cancelled posted Sales Invoice ${existing.invoice_number} (Reason: ${cancelReason})`
        );
      } else {
        cleanupSaleJournalEntries(saleId);
        db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
        db.prepare('DELETE FROM sales WHERE id = ?').run(saleId);
      }
    });

    tx();
    return res.json({
      success: true,
      message:
        existing.status === 'completed'
          ? `Sales invoice ${existing.invoice_number} marked CANCELLED and stock/accounting entries reversed.`
          : 'Held/Draft invoice discarded.',
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(400).json({ success: false, error: msg });
  }
}

salesRouter.delete('/:id', handleCancelOrDeleteSale);
salesRouter.post('/:id/cancel', handleCancelOrDeleteSale);

/**
 * GET /api/sales/returns/list
 * List all Sales Returns with search & date filters
 */
salesRouter.get('/returns/list', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { q, customerId, startDate, endDate } = req.query;

    let sql = `
      SELECT
        sr.*,
        a.account_code as customer_code,
        (SELECT COUNT(*) FROM sale_return_items sri WHERE sri.sale_return_id = sr.id) as item_count
      FROM sale_returns sr
      LEFT JOIN accounts a ON sr.customer_account_id = a.id
      WHERE 1=1
    `;
    const params: Array<string | number> = [];

    if (customerId && customerId !== 'All') {
      sql += ' AND sr.customer_account_id = ? ';
      params.push(Number(customerId));
    }
    if (startDate) {
      sql += ' AND sr.return_date >= ? ';
      params.push(String(startDate));
    }
    if (endDate) {
      sql += ' AND sr.return_date <= ? ';
      params.push(String(endDate));
    }
    if (q && String(q).trim() !== '') {
      const term = `%${String(q).trim()}%`;
      sql += ' AND (sr.return_number LIKE ? OR sr.original_invoice_number LIKE ? OR sr.customer_name LIKE ? OR sr.return_reason LIKE ?) ';
      params.push(term, term, term, term);
    }

    sql += ' ORDER BY sr.return_date DESC, sr.id DESC ';
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

    const totalRefund = rows.reduce((sum, r) => sum + Number(r.total_refund_amount || 0), 0);

    res.json({
      success: true,
      count: rows.length,
      summary: {
        totalReturns: rows.length,
        totalRefundAmount: round2(totalRefund),
      },
      data: rows,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/returns/:id
 * Get single Sales Return with items & double-entry journal lines
 */
salesRouter.get('/returns/:id', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const returnId = Number(req.params.id);
    const ret = db
      .prepare(`
        SELECT sr.*, a.account_code as customer_code
        FROM sale_returns sr
        LEFT JOIN accounts a ON sr.customer_account_id = a.id
        WHERE sr.id = ?
      `)
      .get(returnId) as Record<string, unknown> | undefined;

    if (!ret) {
      return res.status(404).json({ success: false, error: 'Sales return not found.' });
    }

    const items = db
      .prepare('SELECT * FROM sale_return_items WHERE sale_return_id = ? ORDER BY id ASC')
      .all(returnId);

    const journalLines = ret.journal_entry_id
      ? db
          .prepare(`
            SELECT jel.*, acc.account_code, acc.account_name, je.entry_number
            FROM journal_entry_lines jel
            JOIN accounts acc ON jel.account_id = acc.id
            JOIN journal_entries je ON jel.journal_entry_id = je.id
            WHERE jel.journal_entry_id = ?
          `)
          .all(Number(ret.journal_entry_id))
      : [];

    res.json({
      success: true,
      data: {
        ...ret,
        items,
        journalLines,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * POST /api/sales/returns
 * Create a Sales Return against an Original Sales Invoice, restore batch stock, and post Double-Entry reversal
 */
salesRouter.post('/returns', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const body = req.body || {};

    const tx = db.transaction(() => {
      const originalSaleId = Number(body.original_sale_id || 0);
      if (!originalSaleId) {
        throw new Error('Original Sales Invoice is required for a Sales Return.');
      }

      const sale = db
        .prepare('SELECT * FROM sales WHERE id = ?')
        .get(originalSaleId) as Record<string, unknown> | undefined;

      if (!sale || sale.status !== 'completed') {
        throw new Error('Original Sales Invoice must be a confirmed completed invoice.');
      }

      const returnNumber = String(body.return_number || '').trim() || getNextSaleReturnNumber();
      const dupCheck = db
        .prepare('SELECT id FROM sale_returns WHERE LOWER(return_number) = LOWER(?)')
        .get(returnNumber);
      if (dupCheck) {
        throw new Error(`Duplicate Sales Return Number "${returnNumber}" is not allowed.`);
      }

      const returnDate = String(body.return_date || getPakistanDateISO()).trim();
      assertPeriodOpen(returnDate, 'record a sales return');
      const refundMode = ['Account Adjustment', 'Cash Refund', 'Bank Refund'].includes(String(body.refund_mode))
        ? String(body.refund_mode)
        : 'Account Adjustment';
      const returnReason = String(body.return_reason || 'Customer medicine return').trim();

      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (rawItems.length === 0) {
        throw new Error('At least one returned item is required.');
      }

      let grossReturnAmount = 0;
      let returnDiscountAmount = 0;
      let taxableReturnAmount = 0;
      let gstAdjustmentAmount = 0;

      interface ProcessedReturnItem {
        originalSaleItemId: number;
        itemId: number;
        variantId: number | null;
        variantCode: string | null;
        variantName: string | null;
        inventoryId: number | null;
        itemCode: string;
        companyName: string;
        itemName: string;
        packing: string;
        unitsPerPack: number;
        stripsPerBox: number;
        batchNumber: string;
        expiryDate: string;
        soldPackQty: number;
        soldBonusQty: number;
        soldLooseQty: number;
        soldTotalUnits: number;
        returnPackQty: number;
        returnBonusQty: number;
        returnLooseQty: number;
        returnedUnits: number;
        returnRate: number;
        looseReturnRate: number;
        discount1Percent: number;
        discount2Percent: number;
        netRate: number;
        discountPercent: number;
        discountAmount: number;
        taxPercent: number;
        taxAmount: number;
        lineTotal: number;
        reason: string;
      }

      const processedItems: ProcessedReturnItem[] = [];

      for (const rItem of rawItems) {
        const origItemId = Number(rItem.original_sale_item_id || 0);
        const origLine = db
          .prepare('SELECT * FROM sale_items WHERE id = ? AND sale_id = ?')
          .get(origItemId, originalSaleId) as Record<string, unknown> | undefined;

        if (!origLine) {
          throw new Error(`Invalid original sale line item ID ${origItemId}.`);
        }

        const parsed = parsePacking(String(origLine.packing || '1x1'));
        const unitsPerPack = Math.max(1, Number(origLine.units_per_pack || parsed.unitsPerPack));
        const returnPackQty = round2(Math.max(0, Number(rItem.return_pack_qty || 0)));
        const returnBonusQty = round2(Math.max(0, Number(rItem.return_bonus_qty || 0)));
        const returnLooseQty = round2(Math.max(0, Number(rItem.return_loose_qty || 0)));
        const returnedUnits = round2((returnPackQty + returnBonusQty) * unitsPerPack + returnLooseQty);

        if (returnedUnits <= 0) continue;

        const soldTotalUnits = round2(Number(origLine.total_units || 0));
        const alreadyReturnedUnits = round2(Number(origLine.returned_total_units || 0));
        const eligibleUnits = round2(soldTotalUnits - alreadyReturnedUnits);

        if (returnedUnits > eligibleUnits) {
          throw new Error(
            `Cannot return ${returnedUnits} units of "${origLine.item_name}" (Batch ${origLine.batch_number}). Eligible remaining sold units: ${eligibleUnits}.`
          );
        }

        const returnRate = round2(Number(rItem.return_rate ?? origLine.unit_price));
        const looseReturnRate = round2(Number(rItem.loose_return_rate ?? origLine.loose_rate ?? returnRate / unitsPerPack));
        const lineGross = round2(returnPackQty * returnRate + returnLooseQty * looseReturnRate);

        const origSeq = resolveLineSequentialDiscounts(origLine as any, returnRate);
        const retSeq = calculateSequentialLineDiscount({
          originalRate: returnRate,
          looseRate: looseReturnRate,
          grossAmount: lineGross,
          discount1Percent: origSeq.discount_1_percent,
          discount2Percent: origSeq.discount_2_percent,
        });
        const discount1Percent = retSeq.discount_1_percent;
        const discount2Percent = retSeq.discount_2_percent;
        const netRate = retSeq.net_rate;
        const discountPercent = retSeq.effective_discount_percent;
        const lineDiscount = retSeq.discount_amount;
        const lineTaxable = round2(Math.max(0, lineGross - lineDiscount));
        const origTaxCfg = resolveItemTaxConfig({
          tax_type: origLine.tax_type as string | undefined,
          tax_value: (origLine.tax_value ?? origLine.tax_percent ?? 0) as number,
          tax_percent: (origLine.tax_percent ?? 0) as number,
        });
        const taxPercent = origTaxCfg.tax_percent;
        const lineTax = calculateLineTax({
          grossAmount: lineGross,
          quantity: returnPackQty,
          looseQuantity: returnLooseQty,
          unitsPerPack,
          taxType: origTaxCfg.tax_type,
          taxValue: origTaxCfg.tax_value,
          taxPercent: origTaxCfg.tax_percent,
        });
        const lineTotal = round2(lineGross + lineTax - lineDiscount);

        grossReturnAmount = round2(grossReturnAmount + lineGross);
        returnDiscountAmount = round2(returnDiscountAmount + lineDiscount);
        taxableReturnAmount = round2(taxableReturnAmount + lineTaxable);
        gstAdjustmentAmount = round2(gstAdjustmentAmount + lineTax);

        processedItems.push({
          originalSaleItemId: origItemId,
          itemId: Number(origLine.item_id),
          variantId: origLine.variant_id ? Number(origLine.variant_id) : null,
          variantCode: origLine.variant_id ? (String(origLine.variant_code || '').trim() || null) : null,
          variantName: origLine.variant_id ? (String(origLine.variant_name || '').trim() || null) : null,
          inventoryId: origLine.inventory_id ? Number(origLine.inventory_id) : null,
          itemCode: String(origLine.item_code),
          companyName: String(origLine.company_name || ''),
          itemName: String(origLine.item_name),
          packing: String(origLine.packing || '1x1'),
          unitsPerPack,
          stripsPerBox: parsed.stripsPerBox,
          batchNumber: String(origLine.batch_number),
          expiryDate: String(origLine.expiry_date),
          soldPackQty: round2(Number(origLine.quantity || 0)),
          soldBonusQty: round2(Number(origLine.bonus_quantity || 0)),
          soldLooseQty: round2(Number(origLine.loose_quantity || 0)),
          soldTotalUnits,
          returnPackQty,
          returnBonusQty,
          returnLooseQty,
          returnedUnits,
          returnRate,
          looseReturnRate,
          discount1Percent,
          discount2Percent,
          netRate,
          discountPercent,
          discountAmount: lineDiscount,
          taxPercent,
          taxAmount: lineTax,
          lineTotal,
          reason: String(rItem.return_reason || returnReason),
        });
      }

      if (processedItems.length === 0) {
        throw new Error('Please enter a return quantity greater than 0 for at least one sold item.');
      }

      // Proportional invoice-level discount adjustment if original sale had an invoice discount
      const origInvoiceDiscPercent = round2(Number(sale.invoice_discount_percent || 0));
      if (origInvoiceDiscPercent > 0) {
        const extraInvDisc = round2((taxableReturnAmount * origInvoiceDiscPercent) / 100);
        returnDiscountAmount = round2(returnDiscountAmount + extraInvDisc);
        taxableReturnAmount = round2(Math.max(0, grossReturnAmount - returnDiscountAmount));
      }

      // Proportional Advance Tax reversal if original sale had Advance Tax
      const origAdvTaxRate = Number(sale.advance_tax_applicable) ? round2(Number(sale.advance_tax_rate || 0)) : 0;
      const returnTaxSettings = db
        .prepare('SELECT calculation_basis FROM advance_tax_settings ORDER BY id DESC LIMIT 1')
        .get() as { calculation_basis?: string } | undefined;
      const returnTaxBasis = String(returnTaxSettings?.calculation_basis || 'taxable_plus_gst');
      let advReturnBase = round2(taxableReturnAmount + gstAdjustmentAmount);
      if (returnTaxBasis === 'taxable_amount') advReturnBase = taxableReturnAmount;
      else if (returnTaxBasis === 'gross_amount') advReturnBase = grossReturnAmount;

      const advanceTaxAdjustmentAmount =
        origAdvTaxRate > 0 ? round2((advReturnBase * origAdvTaxRate) / 100) : 0;

      const totalRefundAmount = round2(taxableReturnAmount + gstAdjustmentAmount + advanceTaxAdjustmentAmount);

      const customerAccountId = Number(sale.customer_account_id || getSystemAccountId('CUS-1001'));
      let refundAccountId: number | null = body.refund_account_id ? Number(body.refund_account_id) : null;
      if (refundMode === 'Cash Refund' && !refundAccountId) {
        refundAccountId = getSystemAccountId('FIN-1010');
      } else if (refundMode === 'Bank Refund' && !refundAccountId) {
        refundAccountId = getSystemAccountId('FIN-1021');
      }

      const srInsert = db.prepare(`
        INSERT INTO sale_returns (
          return_number, return_date, original_sale_id, original_invoice_number,
          customer_account_id, customer_name, refund_mode, refund_account_id,
          gross_return_amount, return_discount_amount, taxable_return_amount,
          gst_adjustment_amount, advance_tax_adjustment_amount, total_refund_amount,
          return_reason, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed')
      `).run(
        returnNumber,
        returnDate,
        originalSaleId,
        String(sale.invoice_number),
        customerAccountId,
        String(sale.customer_name || 'Walk-in Cash Customer'),
        refundMode,
        refundAccountId,
        grossReturnAmount,
        returnDiscountAmount,
        taxableReturnAmount,
        gstAdjustmentAmount,
        advanceTaxAdjustmentAmount,
        totalRefundAmount,
        returnReason
      );

      const saleReturnId = Number(srInsert.lastInsertRowid);

      const insertReturnItemStmt = db.prepare(`
        INSERT INTO sale_return_items (
          sale_return_id, original_sale_item_id, item_id, inventory_id,
          variant_id, variant_code, variant_name,
          item_code, company_name, item_name, packing, units_per_pack,
          batch_number, expiry_date, sold_pack_qty, sold_bonus_qty, sold_loose_qty, sold_total_units,
          return_pack_qty, return_bonus_qty, return_loose_qty, returned_units,
          return_rate, loose_return_rate, discount_1_percent, discount_2_percent, net_rate, discount_percent, discount_amount,
          tax_percent, tax_amount, line_total, return_reason, restock_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'restocked')
      `);

      for (const pItem of processedItems) {
        insertReturnItemStmt.run(
          saleReturnId,
          pItem.originalSaleItemId,
          pItem.itemId,
          pItem.inventoryId,
          pItem.variantId || null,
          pItem.variantCode || null,
          pItem.variantName || null,
          pItem.itemCode,
          pItem.companyName,
          pItem.itemName,
          pItem.packing,
          pItem.unitsPerPack,
          pItem.batchNumber,
          pItem.expiryDate,
          pItem.soldPackQty,
          pItem.soldBonusQty,
          pItem.soldLooseQty,
          pItem.soldTotalUnits,
          pItem.returnPackQty,
          pItem.returnBonusQty,
          pItem.returnLooseQty,
          pItem.returnedUnits,
          pItem.returnRate,
          pItem.looseReturnRate,
          pItem.discount1Percent,
          pItem.discount2Percent,
          pItem.netRate,
          pItem.discountPercent,
          pItem.discountAmount,
          pItem.taxPercent,
          pItem.taxAmount,
          pItem.lineTotal,
          pItem.reason
        );

        // Update returned counters on original sale_items row
        db.prepare(`
          UPDATE sale_items
          SET returned_pack_qty = ROUND(returned_pack_qty + ?, 2),
              returned_loose_qty = ROUND(returned_loose_qty + ?, 2),
              returned_total_units = ROUND(returned_total_units + ?, 2)
          WHERE id = ?
        `).run(pItem.returnPackQty, pItem.returnLooseQty, pItem.returnedUnits, pItem.originalSaleItemId);

        // Restore stock to the original batch in inventory (variant-isolated)
        let invRow = pItem.inventoryId
          ? (db.prepare('SELECT * FROM inventory WHERE id = ?').get(pItem.inventoryId) as Record<string, unknown> | undefined)
          : undefined;
        if (!invRow) {
          invRow = db
            .prepare('SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?')
            .get(pItem.itemId, pItem.variantId || 0, pItem.batchNumber) as Record<string, unknown> | undefined;
        }

        if (invRow) {
          const packRestored = round2(pItem.returnedUnits / pItem.unitsPerPack);
          const newSoldQty = round2(Math.max(0, Number(invRow.sold_qty || 0) - packRestored));
          const newTotalUnits = round2(Number(invRow.total_stock_units || 0) + pItem.returnedUnits);
          const newPackQty = round2(newTotalUnits / pItem.unitsPerPack);
          const newStripQty = round2(newPackQty * pItem.stripsPerBox);
          const newLooseQty = round2(newTotalUnits % pItem.unitsPerPack);

          const itemMin = db
            .prepare('SELECT minimum_stock FROM items WHERE id = ?')
            .get(pItem.itemId) as { minimum_stock: number } | undefined;
          const batchStatus = computeBatchStatus(
            newPackQty,
            pItem.expiryDate,
            Number(itemMin?.minimum_stock || 0)
          );

          db.prepare(`
            UPDATE inventory
            SET sold_qty = ?,
                current_pack_qty = ?,
                current_strip_qty = ?,
                current_loose_qty = ?,
                total_stock_units = ?,
                status = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(
            newSoldQty,
            newPackQty,
            newStripQty,
            newLooseQty,
            newTotalUnits,
            batchStatus,
            Number(invRow.id)
          );

          recordBatchStockMovement({
            movementDate: returnDate,
            itemId: pItem.itemId,
            variantId: pItem.variantId,
            variantCode: pItem.variantCode,
            variantName: pItem.variantName,
            itemCode: pItem.itemCode,
            itemName: pItem.itemName,
            companyName: pItem.companyName,
            inventoryId: Number(invRow.id),
            batchNumber: pItem.batchNumber,
            expiryDate: pItem.expiryDate,
            purchaseDate: String(invRow.purchase_date || ''),
            movementType: 'RETURN_IN_SALEABLE',
            referenceType: 'SALE_RETURN',
            referenceId: saleReturnId,
            referenceNumber: returnNumber,
            partyAccountId: customerAccountId,
            partyName: String(sale.customer_name || 'Walk-in Cash Customer'),
            quantityPacks: packRestored,
            bonusPacks: pItem.returnBonusQty,
            totalUnits: pItem.returnedUnits,
            balanceAfterPacks: newPackQty,
            remarks: `Sales Return ${returnNumber}`,
          });
        }
      }

      // Post balanced Double-Entry Journal Entry for the Sales Return
      const salesReturnsAccountId = getSystemAccountId('SAL-4015');
      const gstPayableAccountId = getSystemAccountId('TAX-2045');
      const advTaxPayableAccountId = getSystemAccountId('TAX-2040');
      const cogsAccountId = getSystemAccountId('EXP-5005');
      const inventoryAssetAccountId = getSystemAccountId('INV-1030');

      let totalCostReversed = 0;
      for (const pItem of processedItems) {
        const origLineCost = db
          .prepare('SELECT cost_price_per_unit FROM sale_items WHERE id = ?')
          .get(pItem.originalSaleItemId) as { cost_price_per_unit: number } | undefined;
        let unitCost = Number(origLineCost?.cost_price_per_unit || 0);
        if (unitCost <= 0 && pItem.inventoryId) {
          const invCost = db
            .prepare('SELECT pack_cost, units_per_pack FROM inventory WHERE id = ?')
            .get(pItem.inventoryId) as { pack_cost: number; units_per_pack: number } | undefined;
          if (invCost) {
            unitCost = round2(Number(invCost.pack_cost || 0) / Math.max(1, Number(invCost.units_per_pack || 1)));
          }
        }
        totalCostReversed = round2(totalCostReversed + pItem.returnedUnits * unitCost);
      }

      const creditTargetAccountId =
        refundMode === 'Account Adjustment'
          ? customerAccountId
          : refundAccountId || getSystemAccountId('FIN-1010');

      const jeTotalSide = round2(totalRefundAmount + totalCostReversed);

      const jeNumber = getNextJournalNumber('JE-SRN');
      const jeRes = db.prepare(`
        INSERT INTO journal_entries (
          entry_number, entry_date, reference_type, reference_id, description,
          total_debit, total_credit, is_balanced, status
        ) VALUES (?, ?, 'SALE_RETURN', ?, ?, ?, ?, 1, 'posted')
      `).run(
        jeNumber,
        returnDate,
        saleReturnId,
        `Sales Return ${returnNumber} against Invoice ${sale.invoice_number} (${refundMode})`,
        jeTotalSide,
        jeTotalSide
      );

      const journalEntryId = Number(jeRes.lastInsertRowid);
      const insertJeLine = db.prepare(`
        INSERT INTO journal_entry_lines (
          journal_entry_id, account_id, ledger_type, debit_amount, credit_amount, narration
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      // Debit Sales Returns Account
      if (taxableReturnAmount > 0) {
        insertJeLine.run(
          journalEntryId,
          salesReturnsAccountId,
          'general',
          taxableReturnAmount,
          0,
          `Medicine Sales Return ${returnNumber} against ${sale.invoice_number}`
        );
      }

      // Debit GST Payable if > 0
      if (gstAdjustmentAmount > 0) {
        insertJeLine.run(
          journalEntryId,
          gstPayableAccountId,
          'general',
          gstAdjustmentAmount,
          0,
          `GST reversal on Sales Return ${returnNumber}`
        );
      }

      // Debit Advance Tax Collected if > 0
      if (advanceTaxAdjustmentAmount > 0) {
        insertJeLine.run(
          journalEntryId,
          advTaxPayableAccountId,
          'general',
          advanceTaxAdjustmentAmount,
          0,
          `Advance Tax reversal on Sales Return ${returnNumber}`
        );
      }

      // Credit Customer Account (or Cash/Bank if refunded directly)
      insertJeLine.run(
        journalEntryId,
        creditTargetAccountId,
        creditTargetAccountId === customerAccountId ? 'customer' : 'general',
        0,
        totalRefundAmount,
        `Sales Return ${returnNumber} credit/refund (${refundMode})`
      );

      // Restore Inventory Asset (Debit INV-1030) and Reverse COGS (Credit EXP-5005)
      if (totalCostReversed > 0) {
        insertJeLine.run(
          journalEntryId,
          inventoryAssetAccountId,
          'general',
          totalCostReversed,
          0,
          `Inventory Stock Restored on Sales Return ${returnNumber}`
        );
        insertJeLine.run(
          journalEntryId,
          cogsAccountId,
          'general',
          0,
          totalCostReversed,
          `Cost of Goods Sold Reversed on Sales Return ${returnNumber}`
        );
      }

      db.prepare('UPDATE sale_returns SET journal_entry_id = ? WHERE id = ?').run(
        journalEntryId,
        saleReturnId
      );

      recalculateAccountBalance(salesReturnsAccountId);
      if (gstAdjustmentAmount > 0) recalculateAccountBalance(gstPayableAccountId);
      if (advanceTaxAdjustmentAmount > 0) recalculateAccountBalance(advTaxPayableAccountId);
      if (totalCostReversed > 0) {
        recalculateAccountBalance(inventoryAssetAccountId);
        recalculateAccountBalance(cogsAccountId);
      }
      recalculateAccountBalance(creditTargetAccountId);
      recalculateAccountBalance(customerAccountId);

      return saleReturnId;
    });

    const newReturnId = tx();
    const created = db.prepare('SELECT * FROM sale_returns WHERE id = ?').get(newReturnId);
    const items = db
      .prepare('SELECT * FROM sale_return_items WHERE sale_return_id = ?')
      .all(newReturnId);

    res.status(201).json({
      success: true,
      message: 'Sales Return recorded, batch stock restored, and accounting entries balanced.',
      data: { ...(created as Record<string, unknown>), items },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/payments
 * List Payment & Receipt Vouchers (Receive Payment, Customer Receipt, Cash Payment, Bank Payment)
 */
salesRouter.get('/payments', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { voucherType, partyId, startDate, endDate, q } = req.query;

    let sql = `
      SELECT
        pv.*,
        pa.account_code as party_code,
        pa.account_name as party_name,
        pa.account_group as party_group,
        fa.account_code as financial_code,
        fa.account_name as financial_name,
        je.entry_number as journal_entry_number
      FROM payment_vouchers pv
      JOIN accounts pa ON pv.party_account_id = pa.id
      JOIN accounts fa ON pv.financial_account_id = fa.id
      LEFT JOIN journal_entries je ON pv.journal_entry_id = je.id
      WHERE 1=1
    `;
    const params: Array<string | number> = [];

    if (voucherType && voucherType !== 'All') {
      sql += ' AND pv.voucher_type = ? ';
      params.push(String(voucherType));
    }
    if (partyId && partyId !== 'All') {
      sql += ' AND pv.party_account_id = ? ';
      params.push(Number(partyId));
    }
    if (startDate) {
      sql += ' AND pv.voucher_date >= ? ';
      params.push(String(startDate));
    }
    if (endDate) {
      sql += ' AND pv.voucher_date <= ? ';
      params.push(String(endDate));
    }
    if (q && String(q).trim() !== '') {
      const term = `%${String(q).trim()}%`;
      sql += ' AND (pv.voucher_number LIKE ? OR pa.account_name LIKE ? OR pv.reference_number LIKE ? OR pv.description LIKE ?) ';
      params.push(term, term, term, term);
    }

    sql += ' ORDER BY pv.voucher_date DESC, pv.id DESC LIMIT 200 ';
    const rows = db.prepare(sql).all(...params);

    res.json({
      success: true,
      count: rows.length,
      data: rows,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * POST /api/sales/payments
 * Create a Payment or Receipt Voucher with balanced Double-Entry posting
 */
salesRouter.post('/payments', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const body = req.body || {};

    const tx = db.transaction(() => {
      const voucherType = String(body.voucher_type || 'receive_payment');
      if (!['receive_payment', 'customer_receipt', 'cash_payment', 'bank_payment'].includes(voucherType)) {
        throw new Error('Invalid voucher type.');
      }

      const partyAccountId = Number(body.party_account_id || 0);
      if (!partyAccountId) {
        throw new Error('Please select a Customer / Supplier / Party Account.');
      }

      let financialAccountId = Number(body.financial_account_id || 0);
      if (!financialAccountId) {
        financialAccountId =
          voucherType === 'bank_payment' || String(body.payment_method) === 'Bank Transfer'
            ? getSystemAccountId('FIN-1021')
            : getSystemAccountId('FIN-1010');
      }

      const amount = round2(Number(body.amount || 0));
      if (amount <= 0) {
        throw new Error('Payment amount must be greater than 0.');
      }

      const voucherNumber = String(body.voucher_number || '').trim() || getNextVoucherNumber();
      const voucherDate = String(body.voucher_date || getPakistanDateISO()).trim();
      assertPeriodOpen(voucherDate, 'record a payment or receipt voucher');
      const paymentMethod = ['Cash', 'Bank Transfer', 'Cheque', 'Online'].includes(String(body.payment_method))
        ? String(body.payment_method)
        : voucherType === 'bank_payment'
        ? 'Bank Transfer'
        : 'Cash';
      const referenceNumber = String(body.reference_number || '').trim();

      const partyAcc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(partyAccountId) as Record<
        string,
        unknown
      >;
      const finAcc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(financialAccountId) as Record<
        string,
        unknown
      >;

      if (!partyAcc || !finAcc) {
        throw new Error('Selected accounts could not be found.');
      }

      const isReceipt = voucherType === 'receive_payment' || voucherType === 'customer_receipt';
      const defaultDesc = isReceipt
        ? `Payment received from ${partyAcc.account_name} into ${finAcc.account_name}`
        : `Payment made to ${partyAcc.account_name} from ${finAcc.account_name}`;
      const description = String(body.description || defaultDesc).trim();

      const jeNumber = getNextJournalNumber(isReceipt ? 'JE-RCV' : 'JE-PAY');
      const jeRes = db.prepare(`
        INSERT INTO journal_entries (
          entry_number, entry_date, reference_type, reference_id, description,
          total_debit, total_credit, is_balanced, status
        ) VALUES (?, ?, 'VOUCHER', NULL, ?, ?, ?, 1, 'posted')
      `).run(
        jeNumber,
        voucherDate,
        description,
        amount,
        amount
      );
      const journalEntryId = Number(jeRes.lastInsertRowid);

      const insertJeLine = db.prepare(`
        INSERT INTO journal_entry_lines (
          journal_entry_id, account_id, debit_amount, credit_amount, narration
        ) VALUES (?, ?, ?, ?, ?)
      `);

      if (isReceipt) {
        // Debit Cash/Bank, Credit Customer/Party
        insertJeLine.run(journalEntryId, financialAccountId, amount, 0, description);
        insertJeLine.run(journalEntryId, partyAccountId, 0, amount, description);
      } else {
        // Debit Supplier/Party/Expense, Credit Cash/Bank
        insertJeLine.run(journalEntryId, partyAccountId, amount, 0, description);
        insertJeLine.run(journalEntryId, financialAccountId, 0, amount, description);
      }

      const vchRes = db.prepare(`
        INSERT INTO payment_vouchers (
          voucher_number, voucher_date, voucher_type,
          party_account_id, financial_account_id, amount,
          payment_method, reference_number, description,
          journal_entry_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted')
      `).run(
        voucherNumber,
        voucherDate,
        voucherType,
        partyAccountId,
        financialAccountId,
        amount,
        paymentMethod,
        referenceNumber,
        description,
        journalEntryId
      );

      const voucherId = Number(vchRes.lastInsertRowid);
      db.prepare('UPDATE journal_entries SET reference_id = ? WHERE id = ?').run(voucherId, journalEntryId);

      recalculateAccountBalance(partyAccountId);
      recalculateAccountBalance(financialAccountId);

      return voucherId;
    });

    const newVoucherId = tx();
    const created = db
      .prepare(`
        SELECT pv.*, pa.account_name as party_name, fa.account_name as financial_name
        FROM payment_vouchers pv
        JOIN accounts pa ON pv.party_account_id = pa.id
        JOIN accounts fa ON pv.financial_account_id = fa.id
        WHERE pv.id = ?
      `)
      .get(newVoucherId);

    res.status(201).json({
      success: true,
      message: 'Payment voucher posted and account ledgers updated.',
      data: created,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/ledgers
 * Comprehensive Account Ledger & Statement endpoint for:
 * Customer Ledger, Supplier Ledger, Cash Account Ledger, Bank Account Ledger, General Ledger, Account Statement
 */
salesRouter.get('/ledgers', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { ledgerType = 'customer', accountId, startDate, endDate } = req.query;

    // 1. Filter eligible accounts for the selected ledgerType
    let accWhere = ' WHERE 1=1 ';
    if (ledgerType === 'customer') {
      accWhere += " AND account_group IN ('Customer', 'Customer & Supplier') ";
    } else if (ledgerType === 'supplier') {
      accWhere += " AND account_group IN ('Supplier', 'Customer & Supplier') ";
    } else if (ledgerType === 'cash') {
      accWhere += " AND account_group = 'Cash in Hand' ";
    } else if (ledgerType === 'bank') {
      accWhere += " AND account_group = 'Bank' ";
    }

    const eligibleAccounts = db
      .prepare(`SELECT * FROM accounts ${accWhere} ORDER BY account_code ASC`)
      .all() as Array<Record<string, unknown>>;

    const selectedAccountId = accountId
      ? Number(accountId)
      : eligibleAccounts[0]
      ? Number(eligibleAccounts[0].id)
      : 0;

    if (ledgerType === 'general' && !accountId) {
      // Return General Ledger across all accounts
      let glWhere = ` WHERE je.status = 'posted' AND ${POSTED_INVOICE_JE_FILTER_SQL} `;
      const glParams: Array<string | number> = [];
      if (startDate) {
        glWhere += ' AND je.entry_date >= ? ';
        glParams.push(String(startDate));
      }
      if (endDate) {
        glWhere += ' AND je.entry_date <= ? ';
        glParams.push(String(endDate));
      }

      const lines = db
        .prepare(`
          SELECT
            jel.id,
            je.entry_number,
            je.entry_date,
            je.reference_type as source_type,
            je.description as entry_description,
            acc.id as account_id,
            acc.account_code,
            acc.account_name,
            acc.account_group,
            jel.debit_amount,
            jel.credit_amount,
            jel.narration
          FROM journal_entry_lines jel
          JOIN journal_entries je ON jel.journal_entry_id = je.id
          JOIN accounts acc ON jel.account_id = acc.id
          ${glWhere}
          ORDER BY je.entry_date DESC, je.id DESC, jel.id ASC
          LIMIT 500
        `)
        .all(...glParams) as Array<Record<string, unknown>>;

      const totalDebit = lines.reduce((s, r) => s + Number(r.debit_amount || 0), 0);
      const totalCredit = lines.reduce((s, r) => s + Number(r.credit_amount || 0), 0);

      return res.json({
        success: true,
        ledgerType,
        accounts: eligibleAccounts,
        selectedAccount: null,
        summary: {
          openingBalance: 0,
          openingBalanceType: 'Debit',
          totalDebit: round2(totalDebit),
          totalCredit: round2(totalCredit),
          closingBalance: round2(Math.abs(totalDebit - totalCredit)),
          closingBalanceType: totalDebit >= totalCredit ? 'Debit' : 'Credit',
        },
        entries: lines,
      });
    }

    const selectedAccount = db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(selectedAccountId) as Record<string, unknown> | undefined;

    if (!selectedAccount) {
      return res.json({
        success: true,
        ledgerType,
        accounts: eligibleAccounts,
        selectedAccount: null,
        summary: {
          openingBalance: 0,
          openingBalanceType: 'Debit',
          totalDebit: 0,
          totalCredit: 0,
          closingBalance: 0,
          closingBalanceType: 'Debit',
        },
        entries: [],
      });
    }

    // Calculate opening balance prior to startDate
    const baseOpening = Number(selectedAccount.opening_balance || 0);
    const baseOpeningType = String(selectedAccount.opening_balance_type || 'Debit') as 'Debit' | 'Credit';
    let runningSigned = baseOpeningType === 'Debit' ? baseOpening : -baseOpening;

    if (startDate) {
      const priorSums = db
        .prepare(`
          SELECT
            COALESCE(SUM(jel.debit_amount), 0) as priorDebit,
            COALESCE(SUM(jel.credit_amount), 0) as priorCredit
          FROM journal_entry_lines jel
          JOIN journal_entries je ON jel.journal_entry_id = je.id
          WHERE jel.account_id = ?
            AND je.status = 'posted'
            AND ${POSTED_INVOICE_JE_FILTER_SQL}
            AND je.entry_date < ?
        `)
        .get(selectedAccountId, String(startDate)) as { priorDebit: number; priorCredit: number };

      runningSigned = round2(runningSigned + Number(priorSums.priorDebit || 0) - Number(priorSums.priorCredit || 0));
    }

    const effectiveOpeningBalance = round2(Math.abs(runningSigned));
    const effectiveOpeningType: 'Debit' | 'Credit' = runningSigned >= 0 ? 'Debit' : 'Credit';

    let entryWhere = ` WHERE jel.account_id = ? AND je.status = 'posted' AND ${POSTED_INVOICE_JE_FILTER_SQL} `;
    const entryParams: Array<string | number> = [selectedAccountId];

    if (startDate) {
      entryWhere += ' AND je.entry_date >= ? ';
      entryParams.push(String(startDate));
    }
    if (endDate) {
      entryWhere += ' AND je.entry_date <= ? ';
      entryParams.push(String(endDate));
    }

    const rawEntries = db
      .prepare(`
        SELECT
          jel.id,
          je.id as journal_entry_id,
          je.entry_number,
          je.entry_date,
          je.reference_type as source_type,
          je.reference_id as source_id,
          je.description as entry_description,
          jel.debit_amount,
          jel.credit_amount,
          jel.narration
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        ${entryWhere}
        ORDER BY je.entry_date ASC, je.id ASC, jel.id ASC
      `)
      .all(...entryParams) as Array<Record<string, unknown>>;

    let periodDebit = 0;
    let periodCredit = 0;

    const entriesWithRunning = rawEntries.map((row) => {
      const dr = round2(row.debit_amount);
      const cr = round2(row.credit_amount);
      periodDebit = round2(periodDebit + dr);
      periodCredit = round2(periodCredit + cr);
      runningSigned = round2(runningSigned + dr - cr);
      return {
        ...row,
        debit_amount: dr,
        credit_amount: cr,
        running_balance: round2(Math.abs(runningSigned)),
        running_balance_type: runningSigned >= 0 ? 'Debit' : 'Credit',
      };
    });

    res.json({
      success: true,
      ledgerType,
      accounts: eligibleAccounts,
      selectedAccount,
      summary: {
        openingBalance: effectiveOpeningBalance,
        openingBalanceType: effectiveOpeningType,
        totalDebit: periodDebit,
        totalCredit: periodCredit,
        closingBalance: round2(Math.abs(runningSigned)),
        closingBalanceType: runningSigned >= 0 ? 'Debit' : 'Credit',
      },
      entries: entriesWithRunning,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

/**
 * GET /api/sales/reports/:reportType
 * Comprehensive Sales, Return, Profit, Discount & Tax Analytics Suite:
 * - company-group-sales
 * - yearly-sales
 * - monthly-sales
 * - customer-wise-sales (Party-wise Sales)
 * - party-monthly-sales
 * - yearly-party-comparison
 * - item-wise-sales (Full Pack Equivalent)
 * - salesman-wise-sales
 * - daily-sales
 * - profit-report
 * - discount-report
 * - sales-return-report
 * - tax-summary
 */
salesRouter.get('/reports/:reportType', (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const { reportType } = req.params;
    const rawStart = req.query.startDate || req.query.fromDate;
    const rawEnd = req.query.endDate || req.query.toDate;
    const startDate = rawStart ? String(rawStart).trim() : '';
    const endDate = rawEnd ? String(rawEnd).trim() : '';
    const customerId = req.query.customerId ? String(req.query.customerId).trim() : '';
    const itemId = req.query.itemId ? String(req.query.itemId).trim() : '';
    const salesmanId = req.query.salesmanId ? String(req.query.salesmanId).trim() : '';
    const itemGroup = req.query.itemGroup ? String(req.query.itemGroup).trim() : '';
    const townName = req.query.townName ? String(req.query.townName).trim() : '';
    const areaName = req.query.areaName ? String(req.query.areaName).trim() : '';

    const parseStrList = (val: unknown): string[] => {
      if (!val) return [];
      const arr = Array.isArray(val) ? val : [val];
      return arr
        .flatMap((v) => String(v).split(','))
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s.toUpperCase() !== 'ALL');
    };
    const parseNumList = (val: unknown): number[] =>
      parseStrList(val)
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n) && n > 0);

    const companiesFilter = parseStrList(req.query.companies || req.query.companyNames);
    const itemIdsFilter = parseNumList(req.query.itemIds || (itemId && itemId !== 'All' ? itemId : ''));
    const partyIdsFilter = parseNumList(req.query.partyIds || req.query.customerIds);
    const hasItemScopeFilter =
      companiesFilter.length > 0 ||
      itemIdsFilter.length > 0 ||
      (Boolean(itemGroup) && itemGroup.toUpperCase() !== 'ALL');

    const buildSalesHeaderFilter = () => {
      let where = " WHERE s.status = 'completed' ";
      const params: Array<string | number> = [];
      if (startDate) {
        where += ' AND s.invoice_date >= ? ';
        params.push(startDate);
      }
      if (endDate) {
        where += ' AND s.invoice_date <= ? ';
        params.push(endDate);
      }
      if (partyIdsFilter.length > 0) {
        where += ` AND s.customer_account_id IN (${partyIdsFilter.map(() => '?').join(',')}) `;
        params.push(...partyIdsFilter);
      } else if (customerId && customerId.toUpperCase() !== 'ALL') {
        where += ' AND s.customer_account_id = ? ';
        params.push(Number(customerId));
      }
      if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
        where += ' AND s.salesman_id = ? ';
        params.push(Number(salesmanId));
      }
      if (townName && townName.toUpperCase() !== 'ALL') {
        where += " AND COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
        params.push(townName);
      }
      if (areaName && areaName.toUpperCase() !== 'ALL') {
        where += " AND COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '') = ? ";
        params.push(areaName);
      }
      return { where, params };
    };

    const buildItemScopeClause = () => {
      let clause = '';
      const params: Array<string | number> = [];
      if (companiesFilter.length > 0) {
        clause += ` AND COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') IN (${companiesFilter.map(() => '?').join(',')}) `;
        params.push(...companiesFilter);
      }
      if (itemIdsFilter.length > 0) {
        clause += ` AND si.item_id IN (${itemIdsFilter.map(() => '?').join(',')}) `;
        params.push(...itemIdsFilter);
      }
      if (itemGroup && itemGroup.toUpperCase() !== 'ALL') {
        clause += ` AND COALESCE(NULLIF(TRIM(i.category), ''), 'General') = ? `;
        params.push(itemGroup);
      }
      return { clause, params };
    };

    const buildReturnScopeClause = () => {
      let clause = '';
      const params: Array<string | number> = [];
      if (companiesFilter.length > 0) {
        clause += ` AND COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(sri.company_name), ''), 'General') IN (${companiesFilter.map(() => '?').join(',')}) `;
        params.push(...companiesFilter);
      }
      if (itemIdsFilter.length > 0) {
        clause += ` AND sri.item_id IN (${itemIdsFilter.map(() => '?').join(',')}) `;
        params.push(...itemIdsFilter);
      }
      if (itemGroup && itemGroup.toUpperCase() !== 'ALL') {
        clause += ` AND COALESCE(NULLIF(TRIM(i.category), ''), 'General') = ? `;
        params.push(itemGroup);
      }
      return { clause, params };
    };

    // Helper: aggregate Full Pack quantities + returns cleanly without inflating invoice totals
    const fullPackSaleExpr =
      'COALESCE(si.quantity, 0) + (COALESCE(si.loose_quantity, 0) / CASE WHEN COALESCE(si.units_per_pack, 1) > 0 THEN si.units_per_pack ELSE 1 END)';
    const fullPackRetExpr =
      'COALESCE(sri.return_pack_qty, 0) + (COALESCE(sri.return_loose_qty, 0) / CASE WHEN COALESCE(sri.units_per_pack, 1) > 0 THEN sri.units_per_pack ELSE 1 END)';

    // Simple header filter without accounts join for simple routes
    let dateFilterSales = " WHERE s.status = 'completed' ";
    const salesParams: Array<string | number> = [];
    if (startDate) {
      dateFilterSales += ' AND s.invoice_date >= ? ';
      salesParams.push(startDate);
    }
    if (endDate) {
      dateFilterSales += ' AND s.invoice_date <= ? ';
      salesParams.push(endDate);
    }
    if (customerId && customerId.toUpperCase() !== 'ALL') {
      dateFilterSales += ' AND s.customer_account_id = ? ';
      salesParams.push(Number(customerId));
    }
    if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
      dateFilterSales += ' AND s.salesman_id = ? ';
      salesParams.push(Number(salesmanId));
    }

    // -----------------------------------------------------------------------
    // 1. COMPANY-WISE ITEM GROUP SALES REPORT
    // -----------------------------------------------------------------------
    if (reportType === 'company-group-sales') {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      const saleRows = db
        .prepare(`
          SELECT
            COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') AS company_name,
            COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
            COUNT(DISTINCT s.id) AS invoice_count,
            ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
            ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
            ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_sales,
            ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
            ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS line_net_sales
          FROM sale_items si
          JOIN sales s ON si.sale_id = s.id
          LEFT JOIN items i ON si.item_id = i.id
          LEFT JOIN accounts a ON s.customer_account_id = a.id
          ${where} ${itemScope.clause}
          GROUP BY company_name, item_group
          ORDER BY company_name ASC, line_net_sales DESC
        `)
        .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;

      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND sr.customer_account_id = ? ';
        retParams.push(Number(customerId));
      }

      const retRows = db
        .prepare(`
          SELECT
            COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(sri.company_name), ''), 'General') AS company_name,
            COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
            ROUND(SUM(${fullPackRetExpr}), 2) AS return_qty,
            ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return
          FROM sale_return_items sri
          JOIN sale_returns sr ON sri.sale_return_id = sr.id
          LEFT JOIN items i ON sri.item_id = i.id
          ${retWhere} ${retScope.clause}
          GROUP BY company_name, item_group
        `)
        .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>;

      const retMap = new Map<string, { return_qty: number; sales_return: number }>();
      for (const r of retRows) {
        retMap.set(`${r.company_name}::${r.item_group}`, {
          return_qty: round2(r.return_qty),
          sales_return: round2(r.sales_return),
        });
      }

      const merged = saleRows.map((r) => {
        const key = `${r.company_name}::${r.item_group}`;
        const ret = retMap.get(key) || { return_qty: 0, sales_return: 0 };
        const gross = round2(r.gross_sales);
        const disc = round2(r.discount_amount);
        const lineNet = round2(r.line_net_sales);
        const netAfterReturn = round2(lineNet - ret.sales_return);
        return {
          company_name: String(r.company_name || 'General'),
          item_group: String(r.item_group || 'General'),
          invoice_count: Number(r.invoice_count || 0),
          sale_qty: round2(r.sale_qty),
          bonus_qty: round2(r.bonus_qty),
          return_qty: ret.return_qty,
          gross_sales: gross,
          sales_return: ret.sales_return,
          discount_amount: disc,
          net_sales: netAfterReturn,
        };
      });

      const companySubtotalsMap = new Map<string, Record<string, number>>();
      for (const row of merged) {
        const cur = companySubtotalsMap.get(row.company_name) || {
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          return_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
        };
        cur.invoice_count += row.invoice_count;
        cur.sale_qty = round2(cur.sale_qty + row.sale_qty);
        cur.bonus_qty = round2(cur.bonus_qty + row.bonus_qty);
        cur.return_qty = round2(cur.return_qty + row.return_qty);
        cur.gross_sales = round2(cur.gross_sales + row.gross_sales);
        cur.sales_return = round2(cur.sales_return + row.sales_return);
        cur.discount_amount = round2(cur.discount_amount + row.discount_amount);
        cur.net_sales = round2(cur.net_sales + row.net_sales);
        companySubtotalsMap.set(row.company_name, cur);
      }

      const companySubtotals = Array.from(companySubtotalsMap.entries()).map(([company_name, s]) => ({
        company_name,
        ...s,
      }));

      const totals = merged.reduce(
        (acc, r) => ({
          invoice_count: acc.invoice_count + r.invoice_count,
          sale_qty: round2(acc.sale_qty + r.sale_qty),
          bonus_qty: round2(acc.bonus_qty + r.bonus_qty),
          return_qty: round2(acc.return_qty + r.return_qty),
          gross_sales: round2(acc.gross_sales + r.gross_sales),
          sales_return: round2(acc.sales_return + r.sales_return),
          discount_amount: round2(acc.discount_amount + r.discount_amount),
          net_sales: round2(acc.net_sales + r.net_sales),
        }),
        {
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          return_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
        }
      );

      return res.json({ success: true, reportType, data: merged, companySubtotals, totals });
    }

    // -----------------------------------------------------------------------
    // 2. YEARLY SALES REPORT & 3. MONTH-WISE SALES REPORT
    // -----------------------------------------------------------------------
    if (reportType === 'yearly-sales' || reportType === 'monthly-sales') {
      const periodExpr =
        reportType === 'yearly-sales' ? 'SUBSTR(s.invoice_date, 1, 4)' : 'SUBSTR(s.invoice_date, 1, 7)';
      const retPeriodExpr =
        reportType === 'yearly-sales' ? 'SUBSTR(sr.return_date, 1, 4)' : 'SUBSTR(sr.return_date, 1, 7)';
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      let qtyByPeriod = new Map<string, { sale_qty: number; bonus_qty: number }>();
      let rows: Array<Record<string, unknown>> = [];

      if (hasItemScopeFilter) {
        rows = db
          .prepare(`
            SELECT
              ${periodExpr} AS period_key,
              COUNT(DISTINCT s.id) AS invoice_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_sales,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS total_discount,
              ROUND(SUM(COALESCE(si.tax_amount, 0)), 2) AS total_tax,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS net_sales,
              ROUND(SUM(
                CASE WHEN s.net_total > 0 THEN COALESCE(si.line_total, 0) * (COALESCE(s.paid_amount, 0) / s.net_total) ELSE 0 END
              ), 2) AS received_amount
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where} ${itemScope.clause}
            GROUP BY period_key
            ORDER BY period_key DESC
          `)
          .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;
      } else {
        rows = db
          .prepare(`
            SELECT
              ${periodExpr} AS period_key,
              COUNT(s.id) AS invoice_count,
              ROUND(SUM(s.gross_total), 2) AS gross_sales,
              ROUND(SUM(s.discount_amount), 2) AS total_discount,
              ROUND(SUM(s.tax_amount), 2) AS total_tax,
              ROUND(SUM(s.net_total), 2) AS net_sales,
              ROUND(SUM(s.paid_amount), 2) AS received_amount,
              ROUND(SUM(s.net_total - s.paid_amount), 2) AS outstanding_balance
            FROM sales s
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY period_key
            ORDER BY period_key DESC
          `)
          .all(...params) as Array<Record<string, unknown>>;

        const qtyRows = db
          .prepare(`
            SELECT
              ${periodExpr} AS period_key,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY period_key
          `)
          .all(...params) as Array<Record<string, unknown>>;
        qtyByPeriod = new Map(
          qtyRows.map((q) => [
            String(q.period_key),
            { sale_qty: round2(q.sale_qty), bonus_qty: round2(q.bonus_qty) },
          ])
        );
      }

      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND sr.customer_account_id = ? ';
        retParams.push(Number(customerId));
      }

      const retRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT ${retPeriodExpr} AS period_key, ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return
              FROM sale_return_items sri
              JOIN sale_returns sr ON sri.sale_return_id = sr.id
              LEFT JOIN items i ON sri.item_id = i.id
              ${retWhere} ${retScope.clause}
              GROUP BY period_key
            `)
            .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT ${retPeriodExpr} AS period_key, ROUND(SUM(COALESCE(sr.total_refund_amount, 0)), 2) AS sales_return
              FROM sale_returns sr
              ${retWhere}
              GROUP BY period_key
            `)
            .all(...retParams) as Array<Record<string, unknown>>);

      const retByPeriod = new Map(retRows.map((r) => [String(r.period_key), round2(r.sales_return)]));

      const enriched = rows.map((r) => {
        const key = String(r.period_key || '');
        const qty = hasItemScopeFilter
          ? { sale_qty: round2(r.sale_qty), bonus_qty: round2(r.bonus_qty) }
          : qtyByPeriod.get(key) || { sale_qty: 0, bonus_qty: 0 };
        const salesReturn = retByPeriod.get(key) || 0;
        const gross = round2(r.gross_sales);
        const disc = round2(r.total_discount);
        const netRaw = round2(r.net_sales);
        const netAfterReturn = round2(netRaw - salesReturn);
        const received = round2(r.received_amount);
        const outstanding = round2(Math.max(0, netRaw - received));
        return {
          ...(reportType === 'yearly-sales' ? { sale_year: key } : { sale_month: key }),
          invoice_count: Number(r.invoice_count || 0),
          sale_qty: qty.sale_qty,
          bonus_qty: qty.bonus_qty,
          gross_sales: gross,
          sales_return: salesReturn,
          total_discount: disc,
          discount_amount: disc,
          total_tax: round2(r.total_tax),
          net_sales: netAfterReturn,
          gross_net_sales: netRaw,
          received_amount: received,
          cash_collected: received,
          outstanding_balance: outstanding,
          credit_extended: outstanding,
        };
      });

      const totals = enriched.reduce(
        (acc, r) => ({
          invoice_count: acc.invoice_count + r.invoice_count,
          sale_qty: round2(acc.sale_qty + r.sale_qty),
          bonus_qty: round2(acc.bonus_qty + r.bonus_qty),
          gross_sales: round2(acc.gross_sales + r.gross_sales),
          sales_return: round2(acc.sales_return + r.sales_return),
          discount_amount: round2(acc.discount_amount + r.discount_amount),
          total_tax: round2(acc.total_tax + r.total_tax),
          net_sales: round2(acc.net_sales + r.net_sales),
          received_amount: round2(acc.received_amount + r.received_amount),
          outstanding_balance: round2(acc.outstanding_balance + r.outstanding_balance),
        }),
        {
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          total_tax: 0,
          net_sales: 0,
          received_amount: 0,
          outstanding_balance: 0,
        }
      );

      return res.json({ success: true, reportType, data: enriched, totals });
    }

    // -----------------------------------------------------------------------
    // 4. PARTY-WISE SALES REPORT (customer-wise-sales)
    // -----------------------------------------------------------------------
    if (reportType === 'customer-wise-sales') {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      let partyRows: Array<Record<string, unknown>> = [];
      let qtyByParty = new Map<string, { sale_qty: number; bonus_qty: number }>();

      if (hasItemScopeFilter) {
        partyRows = db
          .prepare(`
            SELECT
              s.customer_account_id,
              COALESCE(a.account_code, 'WALK-IN') AS customer_code,
              s.customer_name,
              COALESCE(a.phone, '') AS customer_phone,
              COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
              COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
              COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), MAX(NULLIF(TRIM(s.salesman), '')), 'Counter') AS salesman_name,
              s.customer_filer_status,
              COUNT(DISTINCT s.id) AS invoice_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_sales,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(si.tax_amount, 0)), 2) AS advance_tax_amount,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS net_sales,
              ROUND(SUM(
                CASE WHEN s.net_total > 0 THEN COALESCE(si.line_total, 0) * (COALESCE(s.paid_amount, 0) / s.net_total) ELSE 0 END
              ), 2) AS paid_amount,
              ROUND(COALESCE(a.current_balance, 0), 2) AS current_ledger_balance,
              COALESCE(a.current_balance_type, 'Debit') AS current_balance_type
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where} ${itemScope.clause}
            GROUP BY s.customer_account_id, s.customer_name
            ORDER BY net_sales DESC
          `)
          .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;
      } else {
        partyRows = db
          .prepare(`
            SELECT
              s.customer_account_id,
              COALESCE(a.account_code, 'WALK-IN') AS customer_code,
              s.customer_name,
              COALESCE(a.phone, '') AS customer_phone,
              COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
              COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
              COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), MAX(NULLIF(TRIM(s.salesman), '')), 'Counter') AS salesman_name,
              s.customer_filer_status,
              COUNT(s.id) AS invoice_count,
              ROUND(SUM(s.gross_total), 2) AS gross_sales,
              ROUND(SUM(s.discount_amount), 2) AS discount_amount,
              ROUND(SUM(s.advance_tax_amount), 2) AS advance_tax_amount,
              ROUND(SUM(s.net_total), 2) AS net_sales,
              ROUND(SUM(s.paid_amount), 2) AS paid_amount,
              ROUND(COALESCE(a.current_balance, 0), 2) AS current_ledger_balance,
              COALESCE(a.current_balance_type, 'Debit') AS current_balance_type
            FROM sales s
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY s.customer_account_id, s.customer_name
            ORDER BY net_sales DESC
          `)
          .all(...params) as Array<Record<string, unknown>>;

        const qtyRows = db
          .prepare(`
            SELECT
              COALESCE(CAST(s.customer_account_id AS TEXT), s.customer_name) AS pkey,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY pkey
          `)
          .all(...params) as Array<Record<string, unknown>>;
        qtyByParty = new Map(
          qtyRows.map((q) => [
            String(q.pkey),
            { sale_qty: round2(q.sale_qty), bonus_qty: round2(q.bonus_qty) },
          ])
        );
      }

      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND sr.customer_account_id = ? ';
        retParams.push(Number(customerId));
      }

      const retRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) AS pkey, ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return
              FROM sale_return_items sri
              JOIN sale_returns sr ON sri.sale_return_id = sr.id
              LEFT JOIN items i ON sri.item_id = i.id
              ${retWhere} ${retScope.clause}
              GROUP BY pkey
            `)
            .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) AS pkey, ROUND(SUM(COALESCE(sr.total_refund_amount, 0)), 2) AS sales_return
              FROM sale_returns sr
              ${retWhere}
              GROUP BY pkey
            `)
            .all(...retParams) as Array<Record<string, unknown>>);

      const retMap = new Map(retRows.map((r) => [String(r.pkey), round2(r.sales_return)]));

      const enriched = partyRows.map((r) => {
        const pkey = r.customer_account_id ? String(r.customer_account_id) : String(r.customer_name);
        const qty = hasItemScopeFilter
          ? { sale_qty: round2(r.sale_qty), bonus_qty: round2(r.bonus_qty) }
          : qtyByParty.get(pkey) || { sale_qty: 0, bonus_qty: 0 };
        const salesReturn = retMap.get(pkey) || 0;
        const netRaw = round2(r.net_sales);
        const netAfterRet = round2(netRaw - salesReturn);
        const paid = round2(r.paid_amount);
        return {
          ...r,
          party_code: String(r.customer_code || ''),
          party_name: String(r.customer_name || ''),
          sale_qty: qty.sale_qty,
          bonus_qty: qty.bonus_qty,
          sales_return: salesReturn,
          net_sales: netAfterRet,
          received_amount: paid,
          outstanding_balance: round2(r.current_ledger_balance),
        };
      });

      const totals = enriched.reduce(
        (acc, r: any) => ({
          invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
          sale_qty: round2(acc.sale_qty + Number(r.sale_qty || 0)),
          bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
          gross_sales: round2(acc.gross_sales + Number(r.gross_sales || 0)),
          sales_return: round2(acc.sales_return + Number(r.sales_return || 0)),
          discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
          net_sales: round2(acc.net_sales + Number(r.net_sales || 0)),
          received_amount: round2(acc.received_amount + Number(r.received_amount || 0)),
          outstanding_balance: round2(acc.outstanding_balance + Number(r.outstanding_balance || 0)),
        }),
        {
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
          received_amount: 0,
          outstanding_balance: 0,
        }
      );

      return res.json({ success: true, reportType, data: enriched, totals });
    }

    // -----------------------------------------------------------------------
    // 5. PARTY-WISE MONTHLY SALES REPORT
    // -----------------------------------------------------------------------
    if (reportType === 'party-monthly-sales') {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      let rows: Array<Record<string, unknown>> = [];
      let qtyMap = new Map<string, { sale_qty: number; bonus_qty: number }>();

      if (hasItemScopeFilter) {
        rows = db
          .prepare(`
            SELECT
              s.customer_account_id,
              COALESCE(a.account_code, 'WALK-IN') AS party_code,
              s.customer_name AS party_name,
              COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
              COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
              COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), MAX(NULLIF(TRIM(s.salesman), '')), 'Counter') AS salesman_name,
              SUBSTR(s.invoice_date, 1, 7) AS sale_month,
              COUNT(DISTINCT s.id) AS invoice_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_sales,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS net_sales,
              ROUND(SUM(
                CASE WHEN s.net_total > 0 THEN COALESCE(si.line_total, 0) * (COALESCE(s.paid_amount, 0) / s.net_total) ELSE 0 END
              ), 2) AS received_amount,
              ROUND(COALESCE(a.current_balance, 0), 2) AS outstanding_balance
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where} ${itemScope.clause}
            GROUP BY s.customer_account_id, s.customer_name, sale_month
            ORDER BY party_name ASC, sale_month DESC
          `)
          .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;
      } else {
        rows = db
          .prepare(`
            SELECT
              s.customer_account_id,
              COALESCE(a.account_code, 'WALK-IN') AS party_code,
              s.customer_name AS party_name,
              COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
              COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
              COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), MAX(NULLIF(TRIM(s.salesman), '')), 'Counter') AS salesman_name,
              SUBSTR(s.invoice_date, 1, 7) AS sale_month,
              COUNT(s.id) AS invoice_count,
              ROUND(SUM(s.gross_total), 2) AS gross_sales,
              ROUND(SUM(s.discount_amount), 2) AS discount_amount,
              ROUND(SUM(s.net_total), 2) AS net_sales,
              ROUND(SUM(s.paid_amount), 2) AS received_amount,
              ROUND(COALESCE(a.current_balance, 0), 2) AS outstanding_balance
            FROM sales s
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY s.customer_account_id, s.customer_name, sale_month
            ORDER BY party_name ASC, sale_month DESC
          `)
          .all(...params) as Array<Record<string, unknown>>;

        const qtyRows = db
          .prepare(`
            SELECT
              COALESCE(CAST(s.customer_account_id AS TEXT), s.customer_name) || '::' || SUBSTR(s.invoice_date, 1, 7) AS pm_key,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${where}
            GROUP BY pm_key
          `)
          .all(...params) as Array<Record<string, unknown>>;
        qtyMap = new Map(
          qtyRows.map((q) => [String(q.pm_key), { sale_qty: round2(q.sale_qty), bonus_qty: round2(q.bonus_qty) }])
        );
      }

      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND sr.customer_account_id = ? ';
        retParams.push(Number(customerId));
      }

      const retRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT
                COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) || '::' || SUBSTR(sr.return_date, 1, 7) AS pm_key,
                ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return
              FROM sale_return_items sri
              JOIN sale_returns sr ON sri.sale_return_id = sr.id
              LEFT JOIN items i ON sri.item_id = i.id
              ${retWhere} ${retScope.clause}
              GROUP BY pm_key
            `)
            .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT
                COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) || '::' || SUBSTR(sr.return_date, 1, 7) AS pm_key,
                ROUND(SUM(COALESCE(sr.total_refund_amount, 0)), 2) AS sales_return
              FROM sale_returns sr
              ${retWhere}
              GROUP BY pm_key
            `)
            .all(...retParams) as Array<Record<string, unknown>>);

      const retMap = new Map(retRows.map((r) => [String(r.pm_key), round2(r.sales_return)]));

      const enriched = rows.map((r) => {
        const pmKey = `${r.customer_account_id ? String(r.customer_account_id) : String(r.party_name)}::${r.sale_month}`;
        const qty = hasItemScopeFilter
          ? { sale_qty: round2(r.sale_qty), bonus_qty: round2(r.bonus_qty) }
          : qtyMap.get(pmKey) || { sale_qty: 0, bonus_qty: 0 };
        const salesReturn = retMap.get(pmKey) || 0;
        const netAfterRet = round2(Number(r.net_sales || 0) - salesReturn);
        return {
          ...r,
          sale_qty: qty.sale_qty,
          bonus_qty: qty.bonus_qty,
          sales_return: salesReturn,
          net_sales: netAfterRet,
          received_amount: round2(r.received_amount),
          outstanding_balance: round2(r.outstanding_balance),
        };
      });

      const partySubtotalsMap = new Map<string, Record<string, any>>();
      for (const r of enriched as any[]) {
        const pKey = String(r.party_name || 'Walk-in');
        const cur = partySubtotalsMap.get(pKey) || {
          party_code: r.party_code,
          party_name: pKey,
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
          received_amount: 0,
        };
        cur.invoice_count += Number(r.invoice_count || 0);
        cur.sale_qty = round2(cur.sale_qty + Number(r.sale_qty || 0));
        cur.bonus_qty = round2(cur.bonus_qty + Number(r.bonus_qty || 0));
        cur.gross_sales = round2(cur.gross_sales + Number(r.gross_sales || 0));
        cur.sales_return = round2(cur.sales_return + Number(r.sales_return || 0));
        cur.discount_amount = round2(cur.discount_amount + Number(r.discount_amount || 0));
        cur.net_sales = round2(cur.net_sales + Number(r.net_sales || 0));
        cur.received_amount = round2(cur.received_amount + Number(r.received_amount || 0));
        partySubtotalsMap.set(pKey, cur);
      }

      const totals = enriched.reduce(
        (acc, r: any) => ({
          invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
          sale_qty: round2(acc.sale_qty + Number(r.sale_qty || 0)),
          bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
          gross_sales: round2(acc.gross_sales + Number(r.gross_sales || 0)),
          sales_return: round2(acc.sales_return + Number(r.sales_return || 0)),
          discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
          net_sales: round2(acc.net_sales + Number(r.net_sales || 0)),
          received_amount: round2(acc.received_amount + Number(r.received_amount || 0)),
        }),
        {
          invoice_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
          received_amount: 0,
        }
      );

      return res.json({
        success: true,
        reportType,
        data: enriched,
        partySubtotals: Array.from(partySubtotalsMap.values()),
        totals,
      });
    }

    // -----------------------------------------------------------------------
    // 6. YEARLY PARTY COMPARISON
    // -----------------------------------------------------------------------
    if (reportType === 'yearly-party-comparison') {
      const currentYear = new Date().getFullYear();
      const year2 = req.query.year2 ? String(req.query.year2).trim() : String(currentYear);
      const year1 = req.query.year1 ? String(req.query.year1).trim() : String(Number(year2) - 1);
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      let baseWhere = " WHERE s.status = 'completed' AND SUBSTR(s.invoice_date, 1, 4) IN (?, ?) ";
      const baseParams: Array<string | number> = [year1, year2];
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        baseWhere += ' AND s.customer_account_id = ? ';
        baseParams.push(Number(customerId));
      }
      if (townName && townName.toUpperCase() !== 'ALL') {
        baseWhere += " AND COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
        baseParams.push(townName);
      }

      const rawRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT
                COALESCE(CAST(s.customer_account_id AS TEXT), s.customer_name) AS pkey,
                s.customer_account_id,
                COALESCE(a.account_code, 'WALK-IN') AS party_code,
                s.customer_name AS party_name,
                COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
                COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
                SUBSTR(s.invoice_date, 1, 4) AS yr,
                COUNT(DISTINCT s.id) AS invoice_count,
                ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
                ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS net_sales
              FROM sale_items si
              JOIN sales s ON si.sale_id = s.id
              LEFT JOIN items i ON si.item_id = i.id
              LEFT JOIN accounts a ON s.customer_account_id = a.id
              ${baseWhere} ${itemScope.clause}
              GROUP BY pkey, yr
            `)
            .all(...baseParams, ...itemScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT
                COALESCE(CAST(s.customer_account_id AS TEXT), s.customer_name) AS pkey,
                s.customer_account_id,
                COALESCE(a.account_code, 'WALK-IN') AS party_code,
                s.customer_name AS party_name,
                COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
                COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
                SUBSTR(s.invoice_date, 1, 4) AS yr,
                COUNT(s.id) AS invoice_count,
                0 AS sale_qty,
                ROUND(SUM(s.net_total), 2) AS net_sales
              FROM sales s
              LEFT JOIN accounts a ON s.customer_account_id = a.id
              ${baseWhere}
              GROUP BY pkey, yr
            `)
            .all(...baseParams) as Array<Record<string, unknown>>);

      const qtyYearRows = hasItemScopeFilter
        ? []
        : (db
            .prepare(`
              SELECT
                COALESCE(CAST(s.customer_account_id AS TEXT), s.customer_name) AS pkey,
                SUBSTR(s.invoice_date, 1, 4) AS yr,
                ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty
              FROM sale_items si
              JOIN sales s ON si.sale_id = s.id
              LEFT JOIN accounts a ON s.customer_account_id = a.id
              ${baseWhere}
              GROUP BY pkey, yr
            `)
            .all(...baseParams) as Array<Record<string, unknown>>);
      const qtyYearMap = new Map(qtyYearRows.map((q) => [`${q.pkey}::${q.yr}`, round2(q.sale_qty)]));

      // Subtract returns for accurate net comparison
      const retCompRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT
                COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) AS pkey,
                SUBSTR(sr.return_date, 1, 4) AS yr,
                ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS ret_amt
              FROM sale_return_items sri
              JOIN sale_returns sr ON sri.sale_return_id = sr.id
              LEFT JOIN items i ON sri.item_id = i.id
              WHERE sr.status = 'completed' AND SUBSTR(sr.return_date, 1, 4) IN (?, ?) ${retScope.clause}
              GROUP BY pkey, yr
            `)
            .all(year1, year2, ...retScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT
                COALESCE(CAST(sr.customer_account_id AS TEXT), sr.customer_name) AS pkey,
                SUBSTR(sr.return_date, 1, 4) AS yr,
                ROUND(SUM(COALESCE(sr.total_refund_amount, 0)), 2) AS ret_amt
              FROM sale_returns sr
              WHERE sr.status = 'completed' AND SUBSTR(sr.return_date, 1, 4) IN (?, ?)
              GROUP BY pkey, yr
            `)
            .all(year1, year2) as Array<Record<string, unknown>>);
      const retCompMap = new Map(retCompRows.map((r) => [`${r.pkey}::${r.yr}`, round2(r.ret_amt)]));

      const partyCompMap = new Map<string, any>();
      for (const r of rawRows) {
        const pkey = String(r.pkey);
        if (!partyCompMap.has(pkey)) {
          partyCompMap.set(pkey, {
            customer_account_id: r.customer_account_id,
            party_code: String(r.party_code || ''),
            party_name: String(r.party_name || ''),
            town_name: String(r.town_name || '—'),
            area_name: String(r.area_name || '—'),
            year1,
            year2,
            year1_invoices: 0,
            year1_qty: 0,
            year1_net_sales: 0,
            year2_invoices: 0,
            year2_qty: 0,
            year2_net_sales: 0,
          });
        }
        const entry = partyCompMap.get(pkey);
        const yr = String(r.yr);
        const qty = hasItemScopeFilter ? round2(r.sale_qty) : qtyYearMap.get(`${pkey}::${yr}`) || 0;
        const retAmt = retCompMap.get(`${pkey}::${yr}`) || 0;
        const net = round2(Number(r.net_sales || 0) - retAmt);
        if (yr === year1) {
          entry.year1_invoices = Number(r.invoice_count || 0);
          entry.year1_qty = qty;
          entry.year1_net_sales = net;
        } else if (yr === year2) {
          entry.year2_invoices = Number(r.invoice_count || 0);
          entry.year2_qty = qty;
          entry.year2_net_sales = net;
        }
      }

      const comparisonRows = Array.from(partyCompMap.values())
        .map((c) => {
          const diffAmt = round2(c.year2_net_sales - c.year1_net_sales);
          const diffQty = round2(c.year2_qty - c.year1_qty);
          const growthPct =
            c.year1_net_sales > 0
              ? round2((diffAmt / c.year1_net_sales) * 100)
              : c.year2_net_sales > 0
              ? 100
              : 0;
          return {
            ...c,
            variance_qty: diffQty,
            variance_amount: diffAmt,
            growth_percent: growthPct,
          };
        })
        .sort((a, b) => b.year2_net_sales - a.year2_net_sales);

      const totals = comparisonRows.reduce(
        (acc, r) => ({
          year1_qty: round2(acc.year1_qty + r.year1_qty),
          year1_net_sales: round2(acc.year1_net_sales + r.year1_net_sales),
          year2_qty: round2(acc.year2_qty + r.year2_qty),
          year2_net_sales: round2(acc.year2_net_sales + r.year2_net_sales),
          variance_qty: round2(acc.variance_qty + r.variance_qty),
          variance_amount: round2(acc.variance_amount + r.variance_amount),
        }),
        {
          year1_qty: 0,
          year1_net_sales: 0,
          year2_qty: 0,
          year2_net_sales: 0,
          variance_qty: 0,
          variance_amount: 0,
        }
      );

      return res.json({ success: true, reportType, year1, year2, data: comparisonRows, totals });
    }

    // -----------------------------------------------------------------------
    // 7. ITEM-WISE SALES REPORT (Enforces Compulsory Full Pack Rule, NO Loose Qty!)
    // -----------------------------------------------------------------------
    if (reportType === 'item-wise-sales') {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      const saleRows = db
        .prepare(`
          SELECT
            si.item_id,
            COALESCE(NULLIF(TRIM(i.item_code), ''), si.item_code) AS item_code,
            COALESCE(NULLIF(TRIM(i.item_name), ''), si.item_name) AS item_name,
            COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') AS company_name,
            COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
            COALESCE(NULLIF(TRIM(i.packing), ''), si.packing) AS packing,
            COUNT(DISTINCT s.id) AS invoice_count,
            ROUND(SUM(${fullPackSaleExpr}), 2) AS total_pack_qty,
            ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS total_bonus_qty,
            ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_amount,
            ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
            ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS line_net_sales
          FROM sale_items si
          JOIN sales s ON si.sale_id = s.id
          LEFT JOIN items i ON si.item_id = i.id
          LEFT JOIN accounts a ON s.customer_account_id = a.id
          ${where} ${itemScope.clause}
          GROUP BY COALESCE(si.item_id, si.item_code)
          ORDER BY company_name ASC, line_net_sales DESC
        `)
        .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;

      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (partyIdsFilter.length > 0) {
        retWhere += ` AND COALESCE(sr.customer_account_id, orig_s.customer_account_id) IN (${partyIdsFilter.map(() => '?').join(',')}) `;
        retParams.push(...partyIdsFilter);
      } else if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND COALESCE(sr.customer_account_id, orig_s.customer_account_id) = ? ';
        retParams.push(Number(customerId));
      }
      if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
        retWhere += ' AND COALESCE(orig_s.salesman_id, a.assigned_salesman_id) = ? ';
        retParams.push(Number(salesmanId));
      }
      if (townName && townName.toUpperCase() !== 'ALL') {
        retWhere += " AND COALESCE(NULLIF(TRIM(orig_s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
        retParams.push(townName);
      }
      if (areaName && areaName.toUpperCase() !== 'ALL') {
        retWhere += " AND COALESCE(NULLIF(TRIM(orig_s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '') = ? ";
        retParams.push(areaName);
      }

      const retRows = db
        .prepare(`
          SELECT
            sri.item_id,
            ROUND(SUM(${fullPackRetExpr}), 2) AS return_pack_qty,
            ROUND(SUM(COALESCE(sri.return_bonus_qty, 0)), 2) AS return_bonus_qty,
            ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return_amount
          FROM sale_return_items sri
          JOIN sale_returns sr ON sri.sale_return_id = sr.id
          LEFT JOIN sales orig_s ON sr.original_sale_id = orig_s.id
          LEFT JOIN items i ON sri.item_id = i.id
          LEFT JOIN accounts a ON COALESCE(sr.customer_account_id, orig_s.customer_account_id) = a.id
          ${retWhere} ${retScope.clause}
          GROUP BY sri.item_id
        `)
        .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>;

      const retByItem = new Map(
        retRows.map((r) => [
          Number(r.item_id),
          {
            return_pack_qty: round2(r.return_pack_qty),
            return_bonus_qty: round2(r.return_bonus_qty),
            sales_return_amount: round2(r.sales_return_amount),
          },
        ])
      );

      const enriched = saleRows.map((r) => {
        const ret = retByItem.get(Number(r.item_id)) || {
          return_pack_qty: 0,
          return_bonus_qty: 0,
          sales_return_amount: 0,
        };
        const netSales = round2(Number(r.line_net_sales || 0) - ret.sales_return_amount);
        return {
          ...r,
          sale_qty: round2(r.total_pack_qty),
          bonus_qty: round2(r.total_bonus_qty),
          return_qty: ret.return_pack_qty,
          sales_return: ret.sales_return_amount,
          net_sales_amount: netSales,
        };
      });

      const companySubtotalsMap = new Map<string, Record<string, number>>();
      for (const r of enriched as any[]) {
        const comp = String(r.company_name || 'General');
        const cur = companySubtotalsMap.get(comp) || {
          invoice_count: 0,
          total_pack_qty: 0,
          total_bonus_qty: 0,
          return_qty: 0,
          gross_amount: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales_amount: 0,
        };
        cur.invoice_count += Number(r.invoice_count || 0);
        cur.total_pack_qty = round2(cur.total_pack_qty + Number(r.total_pack_qty || 0));
        cur.total_bonus_qty = round2(cur.total_bonus_qty + Number(r.total_bonus_qty || 0));
        cur.return_qty = round2(cur.return_qty + Number(r.return_qty || 0));
        cur.gross_amount = round2(cur.gross_amount + Number(r.gross_amount || 0));
        cur.sales_return = round2(cur.sales_return + Number(r.sales_return || 0));
        cur.discount_amount = round2(cur.discount_amount + Number(r.discount_amount || 0));
        cur.net_sales_amount = round2(cur.net_sales_amount + Number(r.net_sales_amount || 0));
        companySubtotalsMap.set(comp, cur);
      }

      const totals = enriched.reduce(
        (acc, r: any) => ({
          invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
          total_pack_qty: round2(acc.total_pack_qty + Number(r.total_pack_qty || 0)),
          total_bonus_qty: round2(acc.total_bonus_qty + Number(r.total_bonus_qty || 0)),
          return_qty: round2(acc.return_qty + Number(r.return_qty || 0)),
          gross_amount: round2(acc.gross_amount + Number(r.gross_amount || 0)),
          sales_return: round2(acc.sales_return + Number(r.sales_return || 0)),
          discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
          net_sales_amount: round2(acc.net_sales_amount + Number(r.net_sales_amount || 0)),
        }),
        {
          invoice_count: 0,
          total_pack_qty: 0,
          total_bonus_qty: 0,
          return_qty: 0,
          gross_amount: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales_amount: 0,
        }
      );

      return res.json({
        success: true,
        reportType,
        data: enriched,
        companySubtotals: Array.from(companySubtotalsMap.entries()).map(([company_name, sub]) => ({
          company_name,
          ...sub,
        })),
        totals,
      });
    }

    // -----------------------------------------------------------------------
    // 8. SALESMAN-WISE SALES REPORT
    // -----------------------------------------------------------------------
    if (reportType === 'salesman-wise-sales') {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const retScope = buildReturnScopeClause();

      let salRows: Array<Record<string, unknown>> = [];
      let qtyBySalesman = new Map<string, { sale_qty: number; bonus_qty: number }>();

      if (hasItemScopeFilter) {
        salRows = db
          .prepare(`
            SELECT
              COALESCE(s.salesman_id, 0) AS salesman_id,
              COALESCE(sal.salesman_code, 'COUNTER') AS salesman_code,
              COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(s.salesman), ''), 'Counter Sales') AS salesman_name,
              COUNT(DISTINCT s.id) AS invoice_count,
              COUNT(DISTINCT s.customer_account_id) AS party_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_sales,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS net_sales,
              ROUND(SUM(
                CASE WHEN s.net_total > 0 THEN COALESCE(si.line_total, 0) * (COALESCE(s.paid_amount, 0) / s.net_total) ELSE 0 END
              ), 2) AS received_amount
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            LEFT JOIN salesmen sal ON s.salesman_id = sal.id
            ${where} ${itemScope.clause}
            GROUP BY salesman_id, salesman_name
            ORDER BY net_sales DESC
          `)
          .all(...params, ...itemScope.params) as Array<Record<string, unknown>>;
      } else {
        salRows = db
          .prepare(`
            SELECT
              COALESCE(s.salesman_id, 0) AS salesman_id,
              COALESCE(sal.salesman_code, 'COUNTER') AS salesman_code,
              COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(s.salesman), ''), 'Counter Sales') AS salesman_name,
              COUNT(s.id) AS invoice_count,
              COUNT(DISTINCT s.customer_account_id) AS party_count,
              ROUND(SUM(s.gross_total), 2) AS gross_sales,
              ROUND(SUM(s.discount_amount), 2) AS discount_amount,
              ROUND(SUM(s.net_total), 2) AS net_sales,
              ROUND(SUM(s.paid_amount), 2) AS received_amount,
              ROUND(SUM(s.net_total - s.paid_amount), 2) AS outstanding_balance
            FROM sales s
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            LEFT JOIN salesmen sal ON s.salesman_id = sal.id
            ${where}
            GROUP BY salesman_id, salesman_name
            ORDER BY net_sales DESC
          `)
          .all(...params) as Array<Record<string, unknown>>;

        const qtyRows = db
          .prepare(`
            SELECT
              COALESCE(s.salesman_id, 0) || '::' || COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(s.salesman), ''), 'Counter Sales') AS skey,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            LEFT JOIN salesmen sal ON s.salesman_id = sal.id
            ${where}
            GROUP BY skey
          `)
          .all(...params) as Array<Record<string, unknown>>;
        qtyBySalesman = new Map(
          qtyRows.map((q) => [String(q.skey), { sale_qty: round2(q.sale_qty), bonus_qty: round2(q.bonus_qty) }])
        );
      }

      // Link returns back to original invoice salesman
      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
        retWhere += ' AND orig.salesman_id = ? ';
        retParams.push(Number(salesmanId));
      }

      const retRows = hasItemScopeFilter
        ? (db
            .prepare(`
              SELECT
                COALESCE(orig.salesman_id, 0) || '::' || COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(orig.salesman), ''), 'Counter Sales') AS skey,
                ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS sales_return
              FROM sale_return_items sri
              JOIN sale_returns sr ON sri.sale_return_id = sr.id
              LEFT JOIN sales orig ON sr.original_sale_id = orig.id
              LEFT JOIN salesmen sal ON orig.salesman_id = sal.id
              LEFT JOIN items i ON sri.item_id = i.id
              ${retWhere} ${retScope.clause}
              GROUP BY skey
            `)
            .all(...retParams, ...retScope.params) as Array<Record<string, unknown>>)
        : (db
            .prepare(`
              SELECT
                COALESCE(orig.salesman_id, 0) || '::' || COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(orig.salesman), ''), 'Counter Sales') AS skey,
                ROUND(SUM(COALESCE(sr.total_refund_amount, 0)), 2) AS sales_return
              FROM sale_returns sr
              LEFT JOIN sales orig ON sr.original_sale_id = orig.id
              LEFT JOIN salesmen sal ON orig.salesman_id = sal.id
              ${retWhere}
              GROUP BY skey
            `)
            .all(...retParams) as Array<Record<string, unknown>>);
      const retBySalesman = new Map(retRows.map((r) => [String(r.skey), round2(r.sales_return)]));

      const enriched: Array<Record<string, any>> = salRows.map((r) => {
        const skey = `${r.salesman_id}::${r.salesman_name}`;
        const qty = hasItemScopeFilter
          ? { sale_qty: round2(r.sale_qty), bonus_qty: round2(r.bonus_qty) }
          : qtyBySalesman.get(skey) || { sale_qty: 0, bonus_qty: 0 };
        const salesReturn = retBySalesman.get(skey) || 0;
        const netRaw = round2(r.net_sales);
        const netAfterRet = round2(netRaw - salesReturn);
        const received = round2(r.received_amount);
        const outstanding = hasItemScopeFilter
          ? round2(Math.max(0, netRaw - received))
          : round2(Math.max(0, Number(r.outstanding_balance || 0)));
        return {
          ...r,
          sale_qty: qty.sale_qty,
          bonus_qty: qty.bonus_qty,
          sales_return: salesReturn,
          net_sales: netAfterRet,
          received_amount: received,
          outstanding_balance: outstanding,
        };
      });

      const totals = enriched.reduce(
        (acc, r) => ({
          invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
          party_count: acc.party_count + Number(r.party_count || 0),
          sale_qty: round2(acc.sale_qty + Number(r.sale_qty || 0)),
          bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
          gross_sales: round2(acc.gross_sales + Number(r.gross_sales || 0)),
          sales_return: round2(acc.sales_return + Number(r.sales_return || 0)),
          discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
          net_sales: round2(acc.net_sales + Number(r.net_sales || 0)),
          received_amount: round2(acc.received_amount + Number(r.received_amount || 0)),
          outstanding_balance: round2(acc.outstanding_balance + Number(r.outstanding_balance || 0)),
        }),
        {
          invoice_count: 0,
          party_count: 0,
          sale_qty: 0,
          bonus_qty: 0,
          gross_sales: 0,
          sales_return: 0,
          discount_amount: 0,
          net_sales: 0,
          received_amount: 0,
          outstanding_balance: 0,
        }
      );

      return res.json({ success: true, reportType, data: enriched, totals });
    }

    // -----------------------------------------------------------------------
    // EXISTING REPORTS (Preserved & Full Pack Standardized)
    // -----------------------------------------------------------------------
    if (reportType === 'daily-sales') {
      const rows = db
        .prepare(`
          SELECT
            s.invoice_date as sale_date,
            COUNT(s.id) as invoice_count,
            ROUND(SUM(s.gross_total), 2) as gross_sales,
            ROUND(SUM(s.discount_amount), 2) as total_discount,
            ROUND(SUM(s.tax_amount), 2) as total_tax,
            ROUND(SUM(s.net_total), 2) as net_sales,
            ROUND(SUM(s.paid_amount), 2) as cash_collected,
            ROUND(SUM(s.net_total - s.paid_amount), 2) as credit_extended
          FROM sales s
          ${dateFilterSales}
          GROUP BY s.invoice_date
          ORDER BY s.invoice_date DESC
        `)
        .all(...salesParams);

      return res.json({ success: true, reportType, data: rows });
    }

    if (
      reportType === 'profit-report' ||
      reportType === 'item-profit-report' ||
      reportType === 'invoice-profit-report' ||
      reportType === 'detailed-profit-report' ||
      reportType === 'account-profit-report'
    ) {
      const { where, params } = buildSalesHeaderFilter();
      const itemScope = buildItemScopeClause();
      const invoiceSearch = req.query.invoiceNumber ? String(req.query.invoiceNumber).trim() : '';
      let extraWhere = '';
      const extraParams: Array<string | number> = [];
      if (invoiceSearch) {
        extraWhere += ' AND LOWER(s.invoice_number) LIKE LOWER(?) ';
        extraParams.push(`%${invoiceSearch}%`);
      }

      // Unified line-level CTE calculating accurate FIFO/actual purchase unit cost,
      // full packs + loose units + bonus quantities, line & prorated invoice discounts,
      // and sales returns (both revenue deduction and COGS reversal).
      const profitLineCte = `
        WITH profit_lines AS (
          SELECT
            si.id AS sale_item_id,
            si.sale_id,
            s.invoice_number,
            s.invoice_date,
            s.customer_account_id,
            COALESCE(a.account_code, 'WALK-IN') AS customer_code,
            COALESCE(NULLIF(TRIM(s.customer_name), ''), a.account_name, 'Walk-in Customer') AS customer_name,
            COALESCE(s.salesman_id, 0) AS salesman_id,
            COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(s.salesman), ''), 'Counter') AS salesman_name,
            COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '—') AS town_name,
            COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '—') AS area_name,
            COALESCE(s.payment_mode, 'Cash') AS payment_mode,
            COALESCE(s.invoice_type, 'Retail') AS invoice_type,
            si.item_id,
            COALESCE(NULLIF(TRIM(i.item_code), ''), si.item_code, '') AS item_code,
            COALESCE(NULLIF(TRIM(i.item_name), ''), si.item_name, '') AS item_name,
            COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') AS company_name,
            COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
            COALESCE(NULLIF(TRIM(i.packing), ''), si.packing, '1x1') AS packing,
            COALESCE(NULLIF(TRIM(si.batch_number), ''), COALESCE(inv.batch_number, '—')) AS batch_number,
            COALESCE(NULLIF(TRIM(si.expiry_date), ''), COALESCE(inv.expiry_date, '')) AS expiry_date,
            CASE
              WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0
              THEN COALESCE(si.units_per_pack, i.units_per_pack, 1)
              ELSE 1
            END AS upp,
            COALESCE(si.quantity, 0) AS sold_pack_qty,
            COALESCE(si.loose_quantity, 0) AS sold_loose_qty,
            COALESCE(si.bonus_quantity, 0) AS bonus_qty,
            COALESCE(si.total_units, 0) AS total_units,
            COALESCE(si.returned_pack_qty, 0) AS returned_pack_qty,
            COALESCE(si.returned_loose_qty, 0) AS returned_loose_qty,
            COALESCE(si.returned_total_units, 0) AS returned_total_units,
            (COALESCE(si.total_units, 0) - COALESCE(si.returned_total_units, 0)) AS net_units_sold,
            COALESCE(si.unit_price, 0) AS unit_price,
            COALESCE(si.loose_rate, 0) AS loose_rate,
            COALESCE(si.discount_percent, 0) AS discount_percent,
            COALESCE(si.gross_amount, 0) AS gross_amount,
            COALESCE(si.discount_amount, 0) AS item_discount_amount,
            CASE
              WHEN COALESCE(s.invoice_discount_amount, 0) != 0
                   AND (COALESCE(s.gross_total, 0) - COALESCE(s.item_discount_amount, 0)) > 0
              THEN COALESCE(s.invoice_discount_amount, 0) * (
                COALESCE(si.taxable_amount, 0) * 1.0 / (COALESCE(s.gross_total, 0) - COALESCE(s.item_discount_amount, 0))
              )
              WHEN (COALESCE(s.discount_amount, 0) - COALESCE(s.item_discount_amount, 0)) > 0.01
                   AND COALESCE(s.gross_total, 0) > 0
              THEN (COALESCE(s.discount_amount, 0) - COALESCE(s.item_discount_amount, 0)) * (
                COALESCE(si.gross_amount, 0) * 1.0 / COALESCE(s.gross_total, 0)
              )
              ELSE 0
            END AS alloc_invoice_discount,
            COALESCE(si.taxable_amount, 0) AS raw_line_taxable,
            COALESCE(si.tax_amount, 0) AS line_tax_amount,
            CASE
              WHEN COALESCE(si.cost_price_per_unit, 0) > 0 THEN si.cost_price_per_unit
              WHEN COALESCE(inv.pack_cost, 0) > 0 THEN
                inv.pack_cost * 1.0 / (CASE WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(si.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
              WHEN COALESCE(inv.cost_price, 0) > 0
                   AND COALESCE(inv.cost_price, 0) <= COALESCE(NULLIF(i.purchase_price, 0), inv.cost_price) / (CASE WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 1 THEN 2.0 ELSE 1.0 END)
              THEN inv.cost_price
              WHEN COALESCE(iv.purchase_price, i.purchase_price, 0) > 0 THEN
                COALESCE(iv.purchase_price, i.purchase_price, 0) * 1.0 / (CASE WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(si.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
              ELSE 0
            END AS resolved_unit_cost
          FROM sale_items si
          JOIN sales s ON si.sale_id = s.id
          LEFT JOIN items i ON si.item_id = i.id
          LEFT JOIN item_variants iv ON si.variant_id = iv.id
          LEFT JOIN inventory inv ON si.inventory_id = inv.id
          LEFT JOIN accounts a ON s.customer_account_id = a.id
          LEFT JOIN salesmen sal ON s.salesman_id = sal.id
          ${where} ${itemScope.clause} ${extraWhere}
        ),
        enriched_lines AS (
          SELECT
            pl.*,
            ROUND(pl.resolved_unit_cost * pl.upp, 2) AS resolved_pack_cost,
            ROUND(pl.item_discount_amount + pl.alloc_invoice_discount, 2) AS total_discount_amount,
            (pl.raw_line_taxable - pl.alloc_invoice_discount) AS net_sale_before_return,
            CASE
              WHEN pl.total_units > 0 AND pl.returned_total_units > 0
              THEN (pl.raw_line_taxable - pl.alloc_invoice_discount) * (pl.returned_total_units * 1.0 / pl.total_units)
              ELSE 0
            END AS sales_return_amount,
            CASE
              WHEN pl.total_units > 0
              THEN (pl.raw_line_taxable - pl.alloc_invoice_discount) * (pl.net_units_sold * 1.0 / pl.total_units)
              ELSE (pl.raw_line_taxable - pl.alloc_invoice_discount)
            END AS net_revenue_amount,
            (pl.total_units * pl.resolved_unit_cost) AS gross_cost_amount,
            (pl.returned_total_units * pl.resolved_unit_cost) AS return_cost_reversed,
            (pl.net_units_sold * pl.resolved_unit_cost) AS total_cost_amount,
            (pl.sold_pack_qty + (pl.sold_loose_qty * 1.0 / pl.upp)) AS billable_packs_sold,
            (pl.returned_total_units * 1.0 / pl.upp) AS return_packs_eq,
            (pl.net_units_sold * 1.0 / pl.upp) AS net_packs_sold
          FROM profit_lines pl
        )
      `;

      const allQueryParams = [...params, ...itemScope.params, ...extraParams];

      // ---------------------------------------------------------------------
      // A. ITEM-WISE PROFIT REPORT (profit-report / item-profit-report)
      // ---------------------------------------------------------------------
      if (reportType === 'profit-report' || reportType === 'item-profit-report') {
        const rows = db
          .prepare(`
            ${profitLineCte}
            SELECT
              el.item_id,
              el.item_code,
              el.item_name,
              el.company_name,
              el.item_group,
              el.packing,
              MAX(el.upp) AS units_per_pack,
              COUNT(DISTINCT el.sale_id) AS invoice_count,
              ROUND(SUM(el.sold_pack_qty), 2) AS sold_pack_qty,
              ROUND(SUM(el.sold_loose_qty), 2) AS sold_loose_qty,
              ROUND(SUM(el.bonus_qty), 2) AS bonus_qty,
              ROUND(SUM(el.returned_pack_qty), 2) AS returned_pack_qty,
              ROUND(SUM(el.returned_loose_qty), 2) AS returned_loose_qty,
              ROUND(SUM(el.returned_total_units), 2) AS returned_total_units,
              ROUND(SUM(el.return_packs_eq), 2) AS return_packs_eq,
              ROUND(SUM(el.total_units), 2) AS total_units_sold,
              ROUND(SUM(el.net_units_sold), 2) AS net_total_units,
              ROUND(SUM(el.net_packs_sold), 2) AS net_packs_sold,
              ROUND(AVG(el.resolved_pack_cost), 2) AS avg_pack_cost,
              ROUND(AVG(el.resolved_unit_cost), 4) AS avg_unit_cost,
              ROUND(SUM(el.gross_amount), 2) AS gross_sales_amount,
              ROUND(SUM(el.total_discount_amount), 2) AS discount_amount,
              ROUND(SUM(el.sales_return_amount), 2) AS sales_return_amount,
              ROUND(SUM(el.net_revenue_amount), 2) AS net_revenue_amount,
              ROUND(SUM(el.total_cost_amount), 2) AS total_cost_amount
            FROM enriched_lines el
            GROUP BY COALESCE(el.item_id, el.item_code), el.item_code, el.item_name, el.company_name, el.packing
            ORDER BY net_revenue_amount DESC
          `)
          .all(...allQueryParams) as Array<Record<string, unknown>>;

        const enriched = rows.map((r) => {
          const rev = round2(r.net_revenue_amount);
          const cost = round2(r.total_cost_amount);
          const profit = round2(rev - cost);
          const marginPercent = rev > 0 ? round2((profit / rev) * 100) : 0;
          const markupPercent = cost > 0 ? round2((profit / cost) * 100) : 0;
          return {
            ...r,
            net_units_sold: round2(r.net_packs_sold),
            gross_profit: profit,
            profit_margin_percent: marginPercent,
            markup_percent: markupPercent,
          };
        });

        const totals = enriched.reduce(
          (acc, r: any) => ({
            invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
            sold_pack_qty: round2(acc.sold_pack_qty + Number(r.sold_pack_qty || 0)),
            sold_loose_qty: round2(acc.sold_loose_qty + Number(r.sold_loose_qty || 0)),
            bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
            return_packs_eq: round2(acc.return_packs_eq + Number(r.return_packs_eq || 0)),
            returned_total_units: round2(acc.returned_total_units + Number(r.returned_total_units || 0)),
            net_packs_sold: round2(acc.net_packs_sold + Number(r.net_packs_sold || 0)),
            net_units_sold: round2(acc.net_units_sold + Number(r.net_packs_sold || 0)),
            net_total_units: round2(acc.net_total_units + Number(r.net_total_units || 0)),
            gross_sales_amount: round2(acc.gross_sales_amount + Number(r.gross_sales_amount || 0)),
            discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
            sales_return_amount: round2(acc.sales_return_amount + Number(r.sales_return_amount || 0)),
            net_revenue_amount: round2(acc.net_revenue_amount + Number(r.net_revenue_amount || 0)),
            total_cost_amount: round2(acc.total_cost_amount + Number(r.total_cost_amount || 0)),
            gross_profit: round2(acc.gross_profit + Number(r.gross_profit || 0)),
          }),
          {
            invoice_count: 0,
            sold_pack_qty: 0,
            sold_loose_qty: 0,
            bonus_qty: 0,
            return_packs_eq: 0,
            returned_total_units: 0,
            net_packs_sold: 0,
            net_units_sold: 0,
            net_total_units: 0,
            gross_sales_amount: 0,
            discount_amount: 0,
            sales_return_amount: 0,
            net_revenue_amount: 0,
            total_cost_amount: 0,
            gross_profit: 0,
          }
        );

        const overallMargin =
          totals.net_revenue_amount > 0
            ? round2((totals.gross_profit / totals.net_revenue_amount) * 100)
            : 0;

        return res.json({
          success: true,
          reportType,
          data: enriched,
          totals: { ...totals, profit_margin_percent: overallMargin },
        });
      }

      // ---------------------------------------------------------------------
      // B. INVOICE-WISE PROFIT REPORT (invoice-profit-report)
      // ---------------------------------------------------------------------
      if (reportType === 'invoice-profit-report') {
        const rows = db
          .prepare(`
            ${profitLineCte}
            SELECT
              el.sale_id,
              el.invoice_number,
              el.invoice_date,
              el.customer_account_id,
              el.customer_code,
              el.customer_name,
              el.salesman_name,
              el.town_name,
              el.area_name,
              el.payment_mode,
              el.invoice_type,
              COUNT(el.sale_item_id) AS item_lines_count,
              ROUND(SUM(el.sold_pack_qty), 2) AS sold_pack_qty,
              ROUND(SUM(el.sold_loose_qty), 2) AS sold_loose_qty,
              ROUND(SUM(el.bonus_qty), 2) AS bonus_qty,
              ROUND(SUM(el.returned_total_units), 2) AS returned_total_units,
              ROUND(SUM(el.return_packs_eq), 2) AS return_packs_eq,
              ROUND(SUM(el.net_packs_sold), 2) AS net_packs_sold,
              ROUND(SUM(el.net_units_sold), 2) AS net_total_units,
              ROUND(SUM(el.gross_amount), 2) AS gross_sales_amount,
              ROUND(SUM(el.item_discount_amount), 2) AS item_discount_amount,
              ROUND(SUM(el.alloc_invoice_discount), 2) AS invoice_discount_amount,
              ROUND(SUM(el.total_discount_amount), 2) AS discount_amount,
              ROUND(SUM(el.sales_return_amount), 2) AS sales_return_amount,
              ROUND(SUM(el.net_revenue_amount), 2) AS net_revenue_amount,
              ROUND(SUM(el.total_cost_amount), 2) AS total_cost_amount
            FROM enriched_lines el
            GROUP BY el.sale_id
            ORDER BY el.invoice_date DESC, el.sale_id DESC
          `)
          .all(...allQueryParams) as Array<Record<string, unknown>>;

        const enriched = rows.map((r) => {
          const rev = round2(r.net_revenue_amount);
          const cost = round2(r.total_cost_amount);
          const profit = round2(rev - cost);
          const marginPercent = rev > 0 ? round2((profit / rev) * 100) : 0;
          return {
            ...r,
            gross_profit: profit,
            profit_margin_percent: marginPercent,
          };
        });

        const totals = enriched.reduce(
          (acc, r: any) => ({
            invoice_count: acc.invoice_count + 1,
            item_lines_count: acc.item_lines_count + Number(r.item_lines_count || 0),
            sold_pack_qty: round2(acc.sold_pack_qty + Number(r.sold_pack_qty || 0)),
            sold_loose_qty: round2(acc.sold_loose_qty + Number(r.sold_loose_qty || 0)),
            bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
            return_packs_eq: round2(acc.return_packs_eq + Number(r.return_packs_eq || 0)),
            net_packs_sold: round2(acc.net_packs_sold + Number(r.net_packs_sold || 0)),
            net_total_units: round2(acc.net_total_units + Number(r.net_total_units || 0)),
            gross_sales_amount: round2(acc.gross_sales_amount + Number(r.gross_sales_amount || 0)),
            item_discount_amount: round2(acc.item_discount_amount + Number(r.item_discount_amount || 0)),
            invoice_discount_amount: round2(acc.invoice_discount_amount + Number(r.invoice_discount_amount || 0)),
            discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
            sales_return_amount: round2(acc.sales_return_amount + Number(r.sales_return_amount || 0)),
            net_revenue_amount: round2(acc.net_revenue_amount + Number(r.net_revenue_amount || 0)),
            total_cost_amount: round2(acc.total_cost_amount + Number(r.total_cost_amount || 0)),
            gross_profit: round2(acc.gross_profit + Number(r.gross_profit || 0)),
          }),
          {
            invoice_count: 0,
            item_lines_count: 0,
            sold_pack_qty: 0,
            sold_loose_qty: 0,
            bonus_qty: 0,
            return_packs_eq: 0,
            net_packs_sold: 0,
            net_total_units: 0,
            gross_sales_amount: 0,
            item_discount_amount: 0,
            invoice_discount_amount: 0,
            discount_amount: 0,
            sales_return_amount: 0,
            net_revenue_amount: 0,
            total_cost_amount: 0,
            gross_profit: 0,
          }
        );

        const overallMargin =
          totals.net_revenue_amount > 0
            ? round2((totals.gross_profit / totals.net_revenue_amount) * 100)
            : 0;

        return res.json({
          success: true,
          reportType,
          data: enriched,
          totals: { ...totals, profit_margin_percent: overallMargin },
        });
      }

      // ---------------------------------------------------------------------
      // C. DETAILED PROFIT REPORT (detailed-profit-report)
      // ---------------------------------------------------------------------
      if (reportType === 'detailed-profit-report') {
        const rows = db
          .prepare(`
            ${profitLineCte}
            SELECT
              el.sale_item_id,
              el.sale_id,
              el.invoice_number,
              el.invoice_date,
              el.customer_account_id,
              el.customer_code,
              el.customer_name,
              el.salesman_name,
              el.town_name,
              el.area_name,
              el.item_id,
              el.item_code,
              el.item_name,
              el.company_name,
              el.item_group,
              el.packing,
              el.batch_number,
              el.expiry_date,
              el.upp AS units_per_pack,
              ROUND(el.sold_pack_qty, 2) AS sold_pack_qty,
              ROUND(el.sold_loose_qty, 2) AS sold_loose_qty,
              ROUND(el.bonus_qty, 2) AS bonus_qty,
              ROUND(el.returned_pack_qty, 2) AS returned_pack_qty,
              ROUND(el.returned_loose_qty, 2) AS returned_loose_qty,
              ROUND(el.returned_total_units, 2) AS returned_total_units,
              ROUND(el.return_packs_eq, 2) AS return_packs_eq,
              ROUND(el.total_units, 2) AS total_units_sold,
              ROUND(el.net_units_sold, 2) AS net_total_units,
              ROUND(el.net_packs_sold, 2) AS net_packs_sold,
              ROUND(el.unit_price, 2) AS sale_pack_rate,
              ROUND(el.loose_rate, 2) AS sale_loose_rate,
              ROUND(el.resolved_pack_cost, 2) AS purchase_pack_cost,
              ROUND(el.resolved_unit_cost, 4) AS purchase_unit_cost,
              ROUND(el.gross_amount, 2) AS gross_sales_amount,
              ROUND(el.item_discount_amount, 2) AS item_discount_amount,
              ROUND(el.alloc_invoice_discount, 2) AS invoice_discount_amount,
              ROUND(el.total_discount_amount, 2) AS discount_amount,
              ROUND(el.sales_return_amount, 2) AS sales_return_amount,
              ROUND(el.net_revenue_amount, 2) AS net_revenue_amount,
              ROUND(el.total_cost_amount, 2) AS total_cost_amount
            FROM enriched_lines el
            ORDER BY el.invoice_date DESC, el.sale_id DESC, el.sale_item_id ASC
          `)
          .all(...allQueryParams) as Array<Record<string, unknown>>;

        const enriched = rows.map((r) => {
          const rev = round2(r.net_revenue_amount);
          const cost = round2(r.total_cost_amount);
          const profit = round2(rev - cost);
          const marginPercent = rev > 0 ? round2((profit / rev) * 100) : 0;
          return {
            ...r,
            gross_profit: profit,
            profit_margin_percent: marginPercent,
          };
        });

        const totals = enriched.reduce(
          (acc, r: any) => ({
            line_count: acc.line_count + 1,
            sold_pack_qty: round2(acc.sold_pack_qty + Number(r.sold_pack_qty || 0)),
            sold_loose_qty: round2(acc.sold_loose_qty + Number(r.sold_loose_qty || 0)),
            bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
            return_packs_eq: round2(acc.return_packs_eq + Number(r.return_packs_eq || 0)),
            returned_total_units: round2(acc.returned_total_units + Number(r.returned_total_units || 0)),
            net_packs_sold: round2(acc.net_packs_sold + Number(r.net_packs_sold || 0)),
            net_total_units: round2(acc.net_total_units + Number(r.net_total_units || 0)),
            gross_sales_amount: round2(acc.gross_sales_amount + Number(r.gross_sales_amount || 0)),
            discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
            sales_return_amount: round2(acc.sales_return_amount + Number(r.sales_return_amount || 0)),
            net_revenue_amount: round2(acc.net_revenue_amount + Number(r.net_revenue_amount || 0)),
            total_cost_amount: round2(acc.total_cost_amount + Number(r.total_cost_amount || 0)),
            gross_profit: round2(acc.gross_profit + Number(r.gross_profit || 0)),
          }),
          {
            line_count: 0,
            sold_pack_qty: 0,
            sold_loose_qty: 0,
            bonus_qty: 0,
            return_packs_eq: 0,
            returned_total_units: 0,
            net_packs_sold: 0,
            net_total_units: 0,
            gross_sales_amount: 0,
            discount_amount: 0,
            sales_return_amount: 0,
            net_revenue_amount: 0,
            total_cost_amount: 0,
            gross_profit: 0,
          }
        );

        const overallMargin =
          totals.net_revenue_amount > 0
            ? round2((totals.gross_profit / totals.net_revenue_amount) * 100)
            : 0;

        return res.json({
          success: true,
          reportType,
          data: enriched,
          totals: { ...totals, profit_margin_percent: overallMargin },
        });
      }

      // ---------------------------------------------------------------------
      // D. ACCOUNT / PARTY PROFIT REPORT (account-profit-report)
      // ---------------------------------------------------------------------
      if (reportType === 'account-profit-report') {
        const rows = db
          .prepare(`
            ${profitLineCte}
            SELECT
              el.customer_account_id,
              el.customer_code AS party_code,
              el.customer_name AS party_name,
              el.town_name,
              el.area_name,
              el.salesman_name,
              COUNT(DISTINCT el.sale_id) AS invoice_count,
              ROUND(SUM(el.sold_pack_qty), 2) AS sold_pack_qty,
              ROUND(SUM(el.sold_loose_qty), 2) AS sold_loose_qty,
              ROUND(SUM(el.bonus_qty), 2) AS bonus_qty,
              ROUND(SUM(el.return_packs_eq), 2) AS return_packs_eq,
              ROUND(SUM(el.net_packs_sold), 2) AS net_packs_sold,
              ROUND(SUM(el.gross_amount), 2) AS gross_sales_amount,
              ROUND(SUM(el.total_discount_amount), 2) AS discount_amount,
              ROUND(SUM(el.sales_return_amount), 2) AS sales_return_amount,
              ROUND(SUM(el.net_revenue_amount), 2) AS net_revenue_amount,
              ROUND(SUM(el.total_cost_amount), 2) AS total_cost_amount
            FROM enriched_lines el
            GROUP BY COALESCE(CAST(el.customer_account_id AS TEXT), el.customer_name)
            ORDER BY (SUM(el.net_revenue_amount) - SUM(el.total_cost_amount)) DESC
          `)
          .all(...allQueryParams) as Array<Record<string, unknown>>;

        const enriched = rows.map((r) => {
          const rev = round2(r.net_revenue_amount);
          const cost = round2(r.total_cost_amount);
          const profit = round2(rev - cost);
          const marginPercent = rev > 0 ? round2((profit / rev) * 100) : 0;
          return {
            ...r,
            gross_profit: profit,
            profit_margin_percent: marginPercent,
          };
        });

        const totals = enriched.reduce(
          (acc, r: any) => ({
            invoice_count: acc.invoice_count + Number(r.invoice_count || 0),
            sold_pack_qty: round2(acc.sold_pack_qty + Number(r.sold_pack_qty || 0)),
            sold_loose_qty: round2(acc.sold_loose_qty + Number(r.sold_loose_qty || 0)),
            bonus_qty: round2(acc.bonus_qty + Number(r.bonus_qty || 0)),
            return_packs_eq: round2(acc.return_packs_eq + Number(r.return_packs_eq || 0)),
            net_packs_sold: round2(acc.net_packs_sold + Number(r.net_packs_sold || 0)),
            gross_sales_amount: round2(acc.gross_sales_amount + Number(r.gross_sales_amount || 0)),
            discount_amount: round2(acc.discount_amount + Number(r.discount_amount || 0)),
            sales_return_amount: round2(acc.sales_return_amount + Number(r.sales_return_amount || 0)),
            net_revenue_amount: round2(acc.net_revenue_amount + Number(r.net_revenue_amount || 0)),
            total_cost_amount: round2(acc.total_cost_amount + Number(r.total_cost_amount || 0)),
            gross_profit: round2(acc.gross_profit + Number(r.gross_profit || 0)),
          }),
          {
            invoice_count: 0,
            sold_pack_qty: 0,
            sold_loose_qty: 0,
            bonus_qty: 0,
            return_packs_eq: 0,
            net_packs_sold: 0,
            gross_sales_amount: 0,
            discount_amount: 0,
            sales_return_amount: 0,
            net_revenue_amount: 0,
            total_cost_amount: 0,
            gross_profit: 0,
          }
        );

        const overallMargin =
          totals.net_revenue_amount > 0
            ? round2((totals.gross_profit / totals.net_revenue_amount) * 100)
            : 0;

        return res.json({
          success: true,
          reportType,
          data: enriched,
          totals: { ...totals, profit_margin_percent: overallMargin },
        });
      }
    }

    if (reportType === 'discount-report') {
      const rows = db
        .prepare(`
          SELECT
            s.id,
            s.invoice_number,
            s.invoice_date,
            s.customer_name,
            s.invoice_type,
            s.salesman,
            s.gross_total,
            s.item_discount_amount,
            s.invoice_discount_percent,
            s.invoice_discount_amount,
            s.discount_amount as total_discount,
            s.discount_override_by,
            s.discount_override_reason,
            s.net_total
          FROM sales s
          ${dateFilterSales}
          AND s.discount_amount > 0
          ORDER BY s.invoice_date DESC, s.id DESC
        `)
        .all(...salesParams);

      return res.json({ success: true, reportType, data: rows });
    }

    if (reportType === 'sales-return-report') {
      let retWhere = " WHERE sr.status = 'completed' ";
      const retParams: Array<string | number> = [];
      if (startDate) {
        retWhere += ' AND sr.return_date >= ? ';
        retParams.push(startDate);
      }
      if (endDate) {
        retWhere += ' AND sr.return_date <= ? ';
        retParams.push(endDate);
      }
      if (customerId && customerId.toUpperCase() !== 'ALL') {
        retWhere += ' AND sr.customer_account_id = ? ';
        retParams.push(Number(customerId));
      }

      const rows = db
        .prepare(`
          SELECT
            sr.return_number,
            sr.return_date,
            sr.original_invoice_number,
            sr.customer_name,
            sr.refund_mode,
            sri.item_code,
            sri.item_name,
            COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(sri.company_name), ''), 'General') as company_name,
            sri.batch_number,
            ROUND(${fullPackRetExpr}, 2) as return_pack_qty,
            ROUND(COALESCE(sri.return_bonus_qty, 0), 2) as return_bonus_qty,
            sri.line_total,
            sr.return_reason
          FROM sale_return_items sri
          JOIN sale_returns sr ON sri.sale_return_id = sr.id
          LEFT JOIN items i ON sri.item_id = i.id
          ${retWhere}
          ORDER BY sr.return_date DESC, sr.id DESC
        `)
        .all(...retParams);

      return res.json({ success: true, reportType, data: rows });
    }

    if (reportType === 'tax-summary') {
      const salesTax = db
        .prepare(`
          SELECT
            COUNT(s.id) as sales_invoice_count,
            COALESCE(SUM(s.taxable_amount), 0) as sales_taxable_amount,
            COALESCE(SUM(s.gst_amount), 0) as sales_gst_collected,
            COALESCE(SUM(s.advance_tax_amount), 0) as sales_advance_tax_collected
          FROM sales s
          ${dateFilterSales}
        `)
        .get(...salesParams) as Record<string, number>;

      const purchaseTax = db
        .prepare(`
          SELECT
            COUNT(p.id) as purchase_invoice_count,
            COALESCE(SUM(p.taxable_amount), 0) as purchase_taxable_amount,
            COALESCE(SUM(p.gst_amount), 0) as purchase_gst_paid,
            COALESCE(SUM(p.advance_tax_amount), 0) as purchase_advance_tax_paid
          FROM purchases p
          WHERE p.status = 'completed'
        `)
        .get() as Record<string, number>;

      const settings = db.prepare('SELECT * FROM advance_tax_settings ORDER BY id DESC LIMIT 1').get();
      const history = db.prepare('SELECT * FROM advance_tax_history ORDER BY id DESC LIMIT 50').all();

      return res.json({
        success: true,
        reportType,
        data: {
          salesTax: {
            invoiceCount: Number(salesTax?.sales_invoice_count || 0),
            taxableAmount: round2(salesTax?.sales_taxable_amount),
            gstCollected: round2(salesTax?.sales_gst_collected),
            advanceTaxCollected: round2(salesTax?.sales_advance_tax_collected),
          },
          purchaseTax: {
            invoiceCount: Number(purchaseTax?.purchase_invoice_count || 0),
            taxableAmount: round2(purchaseTax?.purchase_taxable_amount),
            gstPaid: round2(purchaseTax?.purchase_gst_paid),
            advanceTaxPaid: round2(purchaseTax?.purchase_advance_tax_paid),
          },
          settings,
          history,
        },
      });
    }

    if (reportType === 'top-performance') {
      const periodPreset = String(req.query.periodPreset || 'this_month').trim().toLowerCase();
      const rankingParam = String(req.query.ranking || '10').trim().toLowerCase();
      const rankingLimit =
        rankingParam === 'all' || rankingParam === 'overall' || rankingParam === '0'
          ? 0
          : Math.max(1, parseInt(rankingParam, 10) || 10);
      const supplierId = req.query.supplierId ? String(req.query.supplierId).trim() : '';

      const toIsoLocal = (d: Date): string => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      };

      const parseIsoLocal = (iso: string): Date => {
        const parts = String(iso || '').split('-').map(Number);
        if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
          return new Date(parts[0], parts[1] - 1, parts[2]);
        }
        return new Date();
      };

      const resolvePeriodRanges = () => {
        const now = new Date();
        const Y = now.getFullYear();
        const M = now.getMonth();
        const D = now.getDate();

        if (periodPreset === 'today') {
          const cur = toIsoLocal(new Date(Y, M, D));
          const prev = toIsoLocal(new Date(Y, M, D - 1));
          return {
            periodPreset: 'today',
            periodLabel: 'Today',
            comparisonLabel: 'Today vs Previous Day (Yesterday)',
            currentStart: cur,
            currentEnd: cur,
            prevStart: prev,
            prevEnd: prev,
          };
        }

        if (periodPreset === 'last_day') {
          const cur = toIsoLocal(new Date(Y, M, D - 1));
          const prev = toIsoLocal(new Date(Y, M, D - 2));
          return {
            periodPreset: 'last_day',
            periodLabel: 'Last Day (Complete Previous Day)',
            comparisonLabel: 'Last Day vs The Day Before It',
            currentStart: cur,
            currentEnd: cur,
            prevStart: prev,
            prevEnd: prev,
          };
        }

        if (periodPreset === 'last_month') {
          const curStart = toIsoLocal(new Date(Y, M - 1, 1));
          const curEnd = toIsoLocal(new Date(Y, M, 0));
          const prevStart = toIsoLocal(new Date(Y, M - 2, 1));
          const prevEnd = toIsoLocal(new Date(Y, M - 1, 0));
          return {
            periodPreset: 'last_month',
            periodLabel: 'Last Month (Complete Calendar Month)',
            comparisonLabel: 'Last Month vs The Month Before It',
            currentStart: curStart,
            currentEnd: curEnd,
            prevStart,
            prevEnd,
          };
        }

        if (periodPreset === 'this_year') {
          const curStart = toIsoLocal(new Date(Y, 0, 1));
          const curEnd = toIsoLocal(new Date(Y, M, D));
          const prevStart = toIsoLocal(new Date(Y - 1, 0, 1));
          const maxDayInPrevYearMonth = new Date(Y - 1, M + 1, 0).getDate();
          const prevEnd = toIsoLocal(new Date(Y - 1, M, Math.min(D, maxDayInPrevYearMonth)));
          return {
            periodPreset: 'this_year',
            periodLabel: 'This Year (Year-to-Date)',
            comparisonLabel: 'This Year vs Equivalent Elapsed Period of Previous Year',
            currentStart: curStart,
            currentEnd: curEnd,
            prevStart,
            prevEnd,
          };
        }

        if (periodPreset === 'last_year') {
          const curStart = `${Y - 1}-01-01`;
          const curEnd = `${Y - 1}-12-31`;
          const prevStart = `${Y - 2}-01-01`;
          const prevEnd = `${Y - 2}-12-31`;
          return {
            periodPreset: 'last_year',
            periodLabel: `Last Year (${Y - 1} Complete Calendar Year)`,
            comparisonLabel: `Last Year (${Y - 1}) vs The Year Before It (${Y - 2})`,
            currentStart: curStart,
            currentEnd: curEnd,
            prevStart,
            prevEnd,
          };
        }

        if (periodPreset === 'custom' && startDate && endDate) {
          let sDate = parseIsoLocal(startDate);
          let eDate = parseIsoLocal(endDate);
          if (sDate.getTime() > eDate.getTime()) {
            const tmp = sDate;
            sDate = eDate;
            eDate = tmp;
          }
          const durationDays =
            Math.max(1, Math.round((eDate.getTime() - sDate.getTime()) / 86400000) + 1);
          const pEnd = new Date(sDate.getFullYear(), sDate.getMonth(), sDate.getDate() - 1);
          const pStart = new Date(
            pEnd.getFullYear(),
            pEnd.getMonth(),
            pEnd.getDate() - (durationDays - 1)
          );
          return {
            periodPreset: 'custom',
            periodLabel: `Custom Date Range (${durationDays} Day${durationDays > 1 ? 's' : ''})`,
            comparisonLabel: `Custom Range vs Immediately Preceding ${durationDays}-Day Period`,
            currentStart: toIsoLocal(sDate),
            currentEnd: toIsoLocal(eDate),
            prevStart: toIsoLocal(pStart),
            prevEnd: toIsoLocal(pEnd),
          };
        }

        // Default: 'this_month' -> 1st of current month to today vs equivalent elapsed period of previous month
        const curStart = toIsoLocal(new Date(Y, M, 1));
        const curEnd = toIsoLocal(new Date(Y, M, D));
        const prevStart = toIsoLocal(new Date(Y, M - 1, 1));
        const daysInPrevMonth = new Date(Y, M, 0).getDate();
        const prevEnd = toIsoLocal(new Date(Y, M - 1, Math.min(D, daysInPrevMonth)));
        return {
          periodPreset: 'this_month',
          periodLabel: 'This Month (Month-to-Date)',
          comparisonLabel: 'This Month vs Equivalent Elapsed Period of Previous Month',
          currentStart: curStart,
          currentEnd: curEnd,
          prevStart,
          prevEnd,
        };
      };

      const ranges = resolvePeriodRanges();

      // Safe Increment / Decrement calculation helper
      const computeDelta = (
        currAmtRaw: unknown,
        prevAmtRaw: unknown,
        currQtyRaw: unknown,
        prevQtyRaw: unknown,
        currInvRaw: unknown = 0,
        prevInvRaw: unknown = 0
      ) => {
        const current_amount = round2(currAmtRaw);
        const previous_amount = round2(prevAmtRaw);
        const amount_difference = round2(current_amount - previous_amount);

        let amount_pct_change = 0;
        if (previous_amount !== 0) {
          amount_pct_change = round2(
            ((current_amount - previous_amount) / Math.abs(previous_amount)) * 100
          );
        } else if (current_amount > 0) {
          amount_pct_change = 100;
        } else if (current_amount < 0) {
          amount_pct_change = -100;
        }

        const increment_percent = amount_pct_change > 0 ? amount_pct_change : 0;
        const decrement_percent = amount_pct_change < 0 ? round2(Math.abs(amount_pct_change)) : 0;
        const amount_trend: 'Increment' | 'Decrement' | 'No Change' =
          amount_difference > 0 ? 'Increment' : amount_difference < 0 ? 'Decrement' : 'No Change';

        const current_qty = round2(currQtyRaw);
        const previous_qty = round2(prevQtyRaw);
        const qty_difference = round2(current_qty - previous_qty);

        let qty_pct_change = 0;
        if (previous_qty !== 0) {
          qty_pct_change = round2(((current_qty - previous_qty) / Math.abs(previous_qty)) * 100);
        } else if (current_qty > 0) {
          qty_pct_change = 100;
        } else if (current_qty < 0) {
          qty_pct_change = -100;
        }

        const qty_increment_percent = qty_pct_change > 0 ? qty_pct_change : 0;
        const qty_decrement_percent = qty_pct_change < 0 ? round2(Math.abs(qty_pct_change)) : 0;
        const qty_trend: 'Increment' | 'Decrement' | 'No Change' =
          qty_difference > 0 ? 'Increment' : qty_difference < 0 ? 'Decrement' : 'No Change';

        const current_invoices = Number(currInvRaw || 0);
        const previous_invoices = Number(prevInvRaw || 0);
        const invoice_difference = current_invoices - previous_invoices;

        return {
          previous_amount,
          current_amount,
          amount_difference,
          amount_pct_change,
          increment_percent,
          decrement_percent,
          amount_trend,
          previous_qty,
          current_qty,
          qty_difference,
          qty_pct_change,
          qty_increment_percent,
          qty_decrement_percent,
          qty_trend,
          previous_invoices,
          current_invoices,
          invoice_difference,
        };
      };

      const fullPackPurchaseExpr =
        'COALESCE(pi.quantity, 0) + (COALESCE(pi.loose_quantity, 0) / CASE WHEN COALESCE(pi.units_per_pack, 1) > 0 THEN pi.units_per_pack ELSE 1 END)';

      // Load complete period dataset for a given [pStart, pEnd]
      const loadPeriodDataset = (pStart: string, pEnd: string) => {
        // 1. Sales header & item filters
        let sWhere = " WHERE s.status = 'completed' AND DATE(s.invoice_date) >= DATE(?) AND DATE(s.invoice_date) <= DATE(?) ";
        const sParams: Array<string | number> = [pStart, pEnd];

        if (partyIdsFilter.length > 0) {
          sWhere += ` AND s.customer_account_id IN (${partyIdsFilter.map(() => '?').join(',')}) `;
          sParams.push(...partyIdsFilter);
        } else if (customerId && customerId.toUpperCase() !== 'ALL') {
          sWhere += ' AND s.customer_account_id = ? ';
          sParams.push(Number(customerId));
        }
        if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
          sWhere += ' AND s.salesman_id = ? ';
          sParams.push(Number(salesmanId));
        }
        if (townName && townName.toUpperCase() !== 'ALL') {
          sWhere +=
            " AND COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
          sParams.push(townName);
        }
        if (areaName && areaName.toUpperCase() !== 'ALL') {
          sWhere +=
            " AND COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '') = ? ";
          sParams.push(areaName);
        }

        const itemScope = buildItemScopeClause();
        const retScope = buildReturnScopeClause();

        // Sale returns filter
        let srWhere =
          " WHERE sr.status = 'completed' AND DATE(sr.return_date) >= DATE(?) AND DATE(sr.return_date) <= DATE(?) ";
        const srParams: Array<string | number> = [pStart, pEnd];
        if (partyIdsFilter.length > 0) {
          srWhere += ` AND COALESCE(sr.customer_account_id, orig_s.customer_account_id) IN (${partyIdsFilter
            .map(() => '?')
            .join(',')}) `;
          srParams.push(...partyIdsFilter);
        } else if (customerId && customerId.toUpperCase() !== 'ALL') {
          srWhere += ' AND COALESCE(sr.customer_account_id, orig_s.customer_account_id) = ? ';
          srParams.push(Number(customerId));
        }
        if (salesmanId && salesmanId.toUpperCase() !== 'ALL') {
          srWhere += ' AND COALESCE(orig_s.salesman_id, a.assigned_salesman_id) = ? ';
          srParams.push(Number(salesmanId));
        }
        if (townName && townName.toUpperCase() !== 'ALL') {
          srWhere +=
            " AND COALESCE(NULLIF(TRIM(orig_s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
          srParams.push(townName);
        }
        if (areaName && areaName.toUpperCase() !== 'ALL') {
          srWhere +=
            " AND COALESCE(NULLIF(TRIM(orig_s.area_name), ''), NULLIF(TRIM(a.area_name), ''), '') = ? ";
          srParams.push(areaName);
        }

        // 2. Purchases header & item filters
        let pWhere =
          " WHERE p.status = 'completed' AND DATE(p.bill_date) >= DATE(?) AND DATE(p.bill_date) <= DATE(?) ";
        const pParams: Array<string | number> = [pStart, pEnd];
        if (partyIdsFilter.length > 0) {
          pWhere += ` AND p.supplier_account_id IN (${partyIdsFilter.map(() => '?').join(',')}) `;
          pParams.push(...partyIdsFilter);
        } else if (supplierId && supplierId.toUpperCase() !== 'ALL') {
          pWhere += ' AND p.supplier_account_id = ? ';
          pParams.push(Number(supplierId));
        }
        if (townName && townName.toUpperCase() !== 'ALL') {
          pWhere += " AND COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
          pParams.push(townName);
        }
        if (areaName && areaName.toUpperCase() !== 'ALL') {
          pWhere += " AND COALESCE(NULLIF(TRIM(a.area_name), ''), '') = ? ";
          pParams.push(areaName);
        }

        let pItemClause = '';
        const pItemParams: Array<string | number> = [];
        if (companiesFilter.length > 0) {
          pItemClause += ` AND COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pi.company_name), ''), 'General') IN (${companiesFilter
            .map(() => '?')
            .join(',')}) `;
          pItemParams.push(...companiesFilter);
        }
        if (itemIdsFilter.length > 0) {
          pItemClause += ` AND pi.item_id IN (${itemIdsFilter.map(() => '?').join(',')}) `;
          pItemParams.push(...itemIdsFilter);
        }
        if (itemGroup && itemGroup.toUpperCase() !== 'ALL') {
          pItemClause += ` AND COALESCE(NULLIF(TRIM(i.category), ''), 'General') = ? `;
          pItemParams.push(itemGroup);
        }

        let prWhere =
          " WHERE pr.status = 'completed' AND DATE(pr.return_date) >= DATE(?) AND DATE(pr.return_date) <= DATE(?) ";
        const prParams: Array<string | number> = [pStart, pEnd];
        if (partyIdsFilter.length > 0) {
          prWhere += ` AND pr.supplier_account_id IN (${partyIdsFilter.map(() => '?').join(',')}) `;
          prParams.push(...partyIdsFilter);
        } else if (supplierId && supplierId.toUpperCase() !== 'ALL') {
          prWhere += ' AND pr.supplier_account_id = ? ';
          prParams.push(Number(supplierId));
        }
        if (townName && townName.toUpperCase() !== 'ALL') {
          prWhere += " AND COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), '') = ? ";
          prParams.push(townName);
        }
        if (areaName && areaName.toUpperCase() !== 'ALL') {
          prWhere += " AND COALESCE(NULLIF(TRIM(a.area_name), ''), '') = ? ";
          prParams.push(areaName);
        }

        let prItemClause = '';
        const prItemParams: Array<string | number> = [];
        if (companiesFilter.length > 0) {
          prItemClause += ` AND COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pri.company_name), ''), 'General') IN (${companiesFilter
            .map(() => '?')
            .join(',')}) `;
          prItemParams.push(...companiesFilter);
        }
        if (itemIdsFilter.length > 0) {
          prItemClause += ` AND pri.item_id IN (${itemIdsFilter.map(() => '?').join(',')}) `;
          prItemParams.push(...itemIdsFilter);
        }
        if (itemGroup && itemGroup.toUpperCase() !== 'ALL') {
          prItemClause += ` AND COALESCE(NULLIF(TRIM(i.category), ''), 'General') = ? `;
          prItemParams.push(itemGroup);
        }

        // --- A. ITEM SALES ---
        const itemSaleRows = db
          .prepare(`
            SELECT
              si.item_id,
              COALESCE(NULLIF(TRIM(i.item_code), ''), si.item_code) AS item_code,
              COALESCE(NULLIF(TRIM(i.item_name), ''), si.item_name) AS item_name,
              COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') AS company_name,
              COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
              COALESCE(NULLIF(TRIM(i.packing), ''), si.packing) AS packing,
              COUNT(DISTINCT s.id) AS invoice_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_amount,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS line_net_sales
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${sWhere} ${itemScope.clause}
            GROUP BY COALESCE(si.item_id, si.item_code)
          `)
          .all(...sParams, ...itemScope.params) as Array<Record<string, any>>;

        const itemSaleRetRows = db
          .prepare(`
            SELECT
              sri.item_id,
              COALESCE(NULLIF(TRIM(i.item_code), ''), sri.item_code) AS item_code,
              COALESCE(NULLIF(TRIM(i.item_name), ''), sri.item_name) AS item_name,
              COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(sri.company_name), ''), 'General') AS company_name,
              COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
              COALESCE(NULLIF(TRIM(i.packing), ''), sri.packing) AS packing,
              ROUND(SUM(${fullPackRetExpr}), 2) AS return_qty,
              ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS return_amount
            FROM sale_return_items sri
            JOIN sale_returns sr ON sri.sale_return_id = sr.id
            LEFT JOIN sales orig_s ON sr.original_sale_id = orig_s.id
            LEFT JOIN items i ON sri.item_id = i.id
            LEFT JOIN accounts a ON COALESCE(sr.customer_account_id, orig_s.customer_account_id) = a.id
            ${srWhere} ${retScope.clause}
            GROUP BY COALESCE(sri.item_id, sri.item_code)
          `)
          .all(...srParams, ...retScope.params) as Array<Record<string, any>>;

        const itemSalesMap = new Map<string, Record<string, any>>();
        for (const r of itemSaleRows) {
          const key = String(r.item_id || r.item_code);
          itemSalesMap.set(key, {
            item_id: Number(r.item_id || 0),
            item_code: String(r.item_code || ''),
            item_name: String(r.item_name || ''),
            company_name: String(r.company_name || 'General'),
            item_group: String(r.item_group || 'General'),
            packing: String(r.packing || '1x1'),
            invoice_count: Number(r.invoice_count || 0),
            sale_qty: round2(r.sale_qty),
            bonus_qty: round2(r.bonus_qty),
            return_qty: 0,
            net_qty: round2(r.sale_qty),
            gross_amount: round2(r.gross_amount),
            discount_amount: round2(r.discount_amount),
            return_amount: 0,
            net_amount: round2(r.line_net_sales),
          });
        }
        for (const ret of itemSaleRetRows) {
          const key = String(ret.item_id || ret.item_code);
          const existing = itemSalesMap.get(key) || {
            item_id: Number(ret.item_id || 0),
            item_code: String(ret.item_code || ''),
            item_name: String(ret.item_name || ''),
            company_name: String(ret.company_name || 'General'),
            item_group: String(ret.item_group || 'General'),
            packing: String(ret.packing || '1x1'),
            invoice_count: 0,
            sale_qty: 0,
            bonus_qty: 0,
            return_qty: 0,
            net_qty: 0,
            gross_amount: 0,
            discount_amount: 0,
            return_amount: 0,
            net_amount: 0,
          };
          existing.return_qty = round2(ret.return_qty);
          existing.return_amount = round2(ret.return_amount);
          existing.net_qty = round2(existing.sale_qty - existing.return_qty);
          existing.net_amount = round2(existing.net_amount - existing.return_amount);
          itemSalesMap.set(key, existing);
        }

        // --- B. ITEM PURCHASES ---
        const itemPurchaseRows = db
          .prepare(`
            SELECT
              pi.item_id,
              COALESCE(NULLIF(TRIM(i.item_code), ''), pi.item_code) AS item_code,
              COALESCE(NULLIF(TRIM(i.item_name), ''), pi.item_name) AS item_name,
              COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pi.company_name), ''), 'General') AS company_name,
              COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
              COALESCE(NULLIF(TRIM(i.packing), ''), pi.packing) AS packing,
              COUNT(DISTINCT p.id) AS invoice_count,
              ROUND(SUM(${fullPackPurchaseExpr}), 2) AS purchase_qty,
              ROUND(SUM(COALESCE(pi.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(pi.gross_amount, 0)), 2) AS gross_amount,
              ROUND(SUM(COALESCE(pi.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(pi.line_total, 0)), 2) AS line_net_purchases
            FROM purchase_items pi
            JOIN purchases p ON pi.purchase_id = p.id
            LEFT JOIN items i ON pi.item_id = i.id
            LEFT JOIN accounts a ON p.supplier_account_id = a.id
            ${pWhere} ${pItemClause}
            GROUP BY COALESCE(pi.item_id, pi.item_code)
          `)
          .all(...pParams, ...pItemParams) as Array<Record<string, any>>;

        const itemPurRetRows = db
          .prepare(`
            SELECT
              pri.item_id,
              COALESCE(NULLIF(TRIM(i.item_code), ''), pri.item_code) AS item_code,
              COALESCE(NULLIF(TRIM(i.item_name), ''), pri.item_name) AS item_name,
              COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pri.company_name), ''), 'General') AS company_name,
              COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS item_group,
              COALESCE(NULLIF(TRIM(i.packing), ''), pri.packing) AS packing,
              ROUND(SUM(COALESCE(pri.return_quantity, 0)), 2) AS return_qty,
              ROUND(SUM(COALESCE(pri.line_total, 0)), 2) AS return_amount
            FROM purchase_return_items pri
            JOIN purchase_returns pr ON pri.purchase_return_id = pr.id
            LEFT JOIN items i ON pri.item_id = i.id
            LEFT JOIN accounts a ON pr.supplier_account_id = a.id
            ${prWhere} ${prItemClause}
            GROUP BY COALESCE(pri.item_id, pri.item_code)
          `)
          .all(...prParams, ...prItemParams) as Array<Record<string, any>>;

        const itemPurchasesMap = new Map<string, Record<string, any>>();
        for (const r of itemPurchaseRows) {
          const key = String(r.item_id || r.item_code);
          itemPurchasesMap.set(key, {
            item_id: Number(r.item_id || 0),
            item_code: String(r.item_code || ''),
            item_name: String(r.item_name || ''),
            company_name: String(r.company_name || 'General'),
            item_group: String(r.item_group || 'General'),
            packing: String(r.packing || '1x1'),
            invoice_count: Number(r.invoice_count || 0),
            purchase_qty: round2(r.purchase_qty),
            bonus_qty: round2(r.bonus_qty),
            return_qty: 0,
            net_qty: round2(r.purchase_qty),
            gross_amount: round2(r.gross_amount),
            discount_amount: round2(r.discount_amount),
            return_amount: 0,
            net_amount: round2(r.line_net_purchases),
          });
        }
        for (const ret of itemPurRetRows) {
          const key = String(ret.item_id || ret.item_code);
          const existing = itemPurchasesMap.get(key) || {
            item_id: Number(ret.item_id || 0),
            item_code: String(ret.item_code || ''),
            item_name: String(ret.item_name || ''),
            company_name: String(ret.company_name || 'General'),
            item_group: String(ret.item_group || 'General'),
            packing: String(ret.packing || '1x1'),
            invoice_count: 0,
            purchase_qty: 0,
            bonus_qty: 0,
            return_qty: 0,
            net_qty: 0,
            gross_amount: 0,
            discount_amount: 0,
            return_amount: 0,
            net_amount: 0,
          };
          existing.return_qty = round2(ret.return_qty);
          existing.return_amount = round2(ret.return_amount);
          existing.net_qty = round2(existing.purchase_qty - existing.return_qty);
          existing.net_amount = round2(existing.net_amount - existing.return_amount);
          itemPurchasesMap.set(key, existing);
        }

        // --- C. CUSTOMER PERFORMANCE ---
        const custSaleRows = db
          .prepare(`
            SELECT
              COALESCE(s.customer_account_id, 0) AS account_id,
              COALESCE(a.account_code, 'WALK-IN') AS account_code,
              COALESCE(a.account_name, s.customer_name, 'Walk-in Cash Customer') AS party_name,
              COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'General') AS town_name,
              COALESCE(NULLIF(TRIM(s.area_name), ''), NULLIF(TRIM(a.area_name), ''), 'General') AS area_name,
              COUNT(DISTINCT s.id) AS invoice_count,
              ROUND(SUM(${fullPackSaleExpr}), 2) AS sale_qty,
              ROUND(SUM(COALESCE(si.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(si.gross_amount, 0)), 2) AS gross_amount,
              ROUND(SUM(COALESCE(si.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(si.line_total, 0)), 2) AS line_net_sales
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${sWhere} ${itemScope.clause}
            GROUP BY COALESCE(s.customer_account_id, 0), party_name
          `)
          .all(...sParams, ...itemScope.params) as Array<Record<string, any>>;

        const custRetRows = db
          .prepare(`
            SELECT
              COALESCE(sr.customer_account_id, orig_s.customer_account_id, 0) AS account_id,
              COALESCE(a.account_code, 'WALK-IN') AS account_code,
              COALESCE(a.account_name, sr.customer_name, 'Walk-in Cash Customer') AS party_name,
              COALESCE(NULLIF(TRIM(orig_s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'General') AS town_name,
              COALESCE(NULLIF(TRIM(orig_s.area_name), ''), NULLIF(TRIM(a.area_name), ''), 'General') AS area_name,
              ROUND(SUM(${fullPackRetExpr}), 2) AS return_qty,
              ROUND(SUM(COALESCE(sri.line_total, 0)), 2) AS return_amount
            FROM sale_return_items sri
            JOIN sale_returns sr ON sri.sale_return_id = sr.id
            LEFT JOIN sales orig_s ON sr.original_sale_id = orig_s.id
            LEFT JOIN items i ON sri.item_id = i.id
            LEFT JOIN accounts a ON COALESCE(sr.customer_account_id, orig_s.customer_account_id) = a.id
            ${srWhere} ${retScope.clause}
            GROUP BY COALESCE(sr.customer_account_id, orig_s.customer_account_id, 0), party_name
          `)
          .all(...srParams, ...retScope.params) as Array<Record<string, any>>;

        const customersMap = new Map<string, Record<string, any>>();
        for (const r of custSaleRows) {
          const key = `${r.account_id}::${r.party_name}`;
          customersMap.set(key, {
            account_id: Number(r.account_id || 0),
            account_code: String(r.account_code || 'WALK-IN'),
            party_name: String(r.party_name || 'Walk-in Cash Customer'),
            town_name: String(r.town_name || 'General'),
            area_name: String(r.area_name || 'General'),
            invoice_count: Number(r.invoice_count || 0),
            sale_qty: round2(r.sale_qty),
            bonus_qty: round2(r.bonus_qty),
            return_qty: 0,
            net_qty: round2(r.sale_qty),
            gross_amount: round2(r.gross_amount),
            discount_amount: round2(r.discount_amount),
            return_amount: 0,
            net_amount: round2(r.line_net_sales),
          });
        }
        for (const ret of custRetRows) {
          const key = `${ret.account_id}::${ret.party_name}`;
          const existing = customersMap.get(key) || {
            account_id: Number(ret.account_id || 0),
            account_code: String(ret.account_code || 'WALK-IN'),
            party_name: String(ret.party_name || 'Walk-in Cash Customer'),
            town_name: String(ret.town_name || 'General'),
            area_name: String(ret.area_name || 'General'),
            invoice_count: 0,
            sale_qty: 0,
            bonus_qty: 0,
            return_qty: 0,
            net_qty: 0,
            gross_amount: 0,
            discount_amount: 0,
            return_amount: 0,
            net_amount: 0,
          };
          existing.return_qty = round2(ret.return_qty);
          existing.return_amount = round2(ret.return_amount);
          existing.net_qty = round2(existing.sale_qty - existing.return_qty);
          existing.net_amount = round2(existing.net_amount - existing.return_amount);
          customersMap.set(key, existing);
        }

        // --- D. SUPPLIER PERFORMANCE ---
        const supPurRows = db
          .prepare(`
            SELECT
              COALESCE(p.supplier_account_id, 0) AS account_id,
              COALESCE(a.account_code, 'SUP') AS account_code,
              COALESCE(a.account_name, 'Supplier') AS party_name,
              COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'General') AS town_name,
              COALESCE(NULLIF(TRIM(a.area_name), ''), 'General') AS area_name,
              COUNT(DISTINCT p.id) AS invoice_count,
              ROUND(SUM(${fullPackPurchaseExpr}), 2) AS purchase_qty,
              ROUND(SUM(COALESCE(pi.bonus_quantity, 0)), 2) AS bonus_qty,
              ROUND(SUM(COALESCE(pi.gross_amount, 0)), 2) AS gross_amount,
              ROUND(SUM(COALESCE(pi.discount_amount, 0)), 2) AS discount_amount,
              ROUND(SUM(COALESCE(pi.line_total, 0)), 2) AS line_net_purchases
            FROM purchase_items pi
            JOIN purchases p ON pi.purchase_id = p.id
            LEFT JOIN items i ON pi.item_id = i.id
            LEFT JOIN accounts a ON p.supplier_account_id = a.id
            ${pWhere} ${pItemClause}
            GROUP BY COALESCE(p.supplier_account_id, 0), party_name
          `)
          .all(...pParams, ...pItemParams) as Array<Record<string, any>>;

        const supRetRows = db
          .prepare(`
            SELECT
              COALESCE(pr.supplier_account_id, 0) AS account_id,
              COALESCE(a.account_code, 'SUP') AS account_code,
              COALESCE(a.account_name, 'Supplier') AS party_name,
              COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'General') AS town_name,
              COALESCE(NULLIF(TRIM(a.area_name), ''), 'General') AS area_name,
              ROUND(SUM(COALESCE(pri.return_quantity, 0)), 2) AS return_qty,
              ROUND(SUM(COALESCE(pri.line_total, 0)), 2) AS return_amount
            FROM purchase_return_items pri
            JOIN purchase_returns pr ON pri.purchase_return_id = pr.id
            LEFT JOIN items i ON pri.item_id = i.id
            LEFT JOIN accounts a ON pr.supplier_account_id = a.id
            ${prWhere} ${prItemClause}
            GROUP BY COALESCE(pr.supplier_account_id, 0), party_name
          `)
          .all(...prParams, ...prItemParams) as Array<Record<string, any>>;

        const suppliersMap = new Map<string, Record<string, any>>();
        for (const r of supPurRows) {
          const key = `${r.account_id}::${r.party_name}`;
          suppliersMap.set(key, {
            account_id: Number(r.account_id || 0),
            account_code: String(r.account_code || 'SUP'),
            party_name: String(r.party_name || 'Supplier'),
            town_name: String(r.town_name || 'General'),
            area_name: String(r.area_name || 'General'),
            invoice_count: Number(r.invoice_count || 0),
            purchase_qty: round2(r.purchase_qty),
            bonus_qty: round2(r.bonus_qty),
            return_qty: 0,
            net_qty: round2(r.purchase_qty),
            gross_amount: round2(r.gross_amount),
            discount_amount: round2(r.discount_amount),
            return_amount: 0,
            net_amount: round2(r.line_net_purchases),
          });
        }
        for (const ret of supRetRows) {
          const key = `${ret.account_id}::${ret.party_name}`;
          const existing = suppliersMap.get(key) || {
            account_id: Number(ret.account_id || 0),
            account_code: String(ret.account_code || 'SUP'),
            party_name: String(ret.party_name || 'Supplier'),
            town_name: String(ret.town_name || 'General'),
            area_name: String(ret.area_name || 'General'),
            invoice_count: 0,
            purchase_qty: 0,
            bonus_qty: 0,
            return_qty: 0,
            net_qty: 0,
            gross_amount: 0,
            discount_amount: 0,
            return_amount: 0,
            net_amount: 0,
          };
          existing.return_qty = round2(ret.return_qty);
          existing.return_amount = round2(ret.return_amount);
          existing.net_qty = round2(existing.purchase_qty - existing.return_qty);
          existing.net_amount = round2(existing.net_amount - existing.return_amount);
          suppliersMap.set(key, existing);
        }

        // --- E. TOWN-WISE & AREA-WISE PERFORMANCE ---
        const townsMap = new Map<string, Record<string, any>>();
        const areasMap = new Map<string, Record<string, any>>();

        for (const c of customersMap.values()) {
          const tName = c.town_name || 'General';
          const aName = c.area_name || 'General';
          const tRec = townsMap.get(tName) || {
            town_name: tName,
            customer_count: 0,
            supplier_count: 0,
            sales_invoices: 0,
            sales_qty: 0,
            net_sales: 0,
            purchase_invoices: 0,
            purchase_qty: 0,
            net_purchases: 0,
          };
          if (c.invoice_count > 0 || c.return_qty > 0) tRec.customer_count += 1;
          tRec.sales_invoices += Number(c.invoice_count || 0);
          tRec.sales_qty = round2(tRec.sales_qty + Number(c.net_qty || 0));
          tRec.net_sales = round2(tRec.net_sales + Number(c.net_amount || 0));
          townsMap.set(tName, tRec);

          const aKey = `${tName}::${aName}`;
          const aRec = areasMap.get(aKey) || {
            area_name: aName,
            town_name: tName,
            customer_count: 0,
            supplier_count: 0,
            sales_invoices: 0,
            sales_qty: 0,
            net_sales: 0,
            purchase_invoices: 0,
            purchase_qty: 0,
            net_purchases: 0,
          };
          if (c.invoice_count > 0 || c.return_qty > 0) aRec.customer_count += 1;
          aRec.sales_invoices += Number(c.invoice_count || 0);
          aRec.sales_qty = round2(aRec.sales_qty + Number(c.net_qty || 0));
          aRec.net_sales = round2(aRec.net_sales + Number(c.net_amount || 0));
          areasMap.set(aKey, aRec);
        }

        for (const s of suppliersMap.values()) {
          const tName = s.town_name || 'General';
          const aName = s.area_name || 'General';
          const tRec = townsMap.get(tName) || {
            town_name: tName,
            customer_count: 0,
            supplier_count: 0,
            sales_invoices: 0,
            sales_qty: 0,
            net_sales: 0,
            purchase_invoices: 0,
            purchase_qty: 0,
            net_purchases: 0,
          };
          if (s.invoice_count > 0 || s.return_qty > 0) tRec.supplier_count += 1;
          tRec.purchase_invoices += Number(s.invoice_count || 0);
          tRec.purchase_qty = round2(tRec.purchase_qty + Number(s.net_qty || 0));
          tRec.net_purchases = round2(tRec.net_purchases + Number(s.net_amount || 0));
          townsMap.set(tName, tRec);

          const aKey = `${tName}::${aName}`;
          const aRec = areasMap.get(aKey) || {
            area_name: aName,
            town_name: tName,
            customer_count: 0,
            supplier_count: 0,
            sales_invoices: 0,
            sales_qty: 0,
            net_sales: 0,
            purchase_invoices: 0,
            purchase_qty: 0,
            net_purchases: 0,
          };
          if (s.invoice_count > 0 || s.return_qty > 0) aRec.supplier_count += 1;
          aRec.purchase_invoices += Number(s.invoice_count || 0);
          aRec.purchase_qty = round2(aRec.purchase_qty + Number(s.net_qty || 0));
          aRec.net_purchases = round2(aRec.net_purchases + Number(s.net_amount || 0));
          areasMap.set(aKey, aRec);
        }

        // Distinct invoice counts at header level
        const salesHeaderStats = db
          .prepare(`
            SELECT
              COUNT(DISTINCT s.id) AS total_invoices,
              COUNT(DISTINCT CASE WHEN s.customer_account_id IS NOT NULL THEN s.customer_account_id ELSE s.customer_name END) AS active_customers
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN items i ON si.item_id = i.id
            LEFT JOIN accounts a ON s.customer_account_id = a.id
            ${sWhere} ${itemScope.clause}
          `)
          .get(...sParams, ...itemScope.params) as Record<string, number>;

        const purchaseHeaderStats = db
          .prepare(`
            SELECT
              COUNT(DISTINCT p.id) AS total_invoices,
              COUNT(DISTINCT p.supplier_account_id) AS active_suppliers
            FROM purchase_items pi
            JOIN purchases p ON pi.purchase_id = p.id
            LEFT JOIN items i ON pi.item_id = i.id
            LEFT JOIN accounts a ON p.supplier_account_id = a.id
            ${pWhere} ${pItemClause}
          `)
          .get(...pParams, ...pItemParams) as Record<string, number>;

        let totalSales = 0;
        let totalSalesQty = 0;
        for (const it of itemSalesMap.values()) {
          totalSales = round2(totalSales + Number(it.net_amount || 0));
          totalSalesQty = round2(totalSalesQty + Number(it.net_qty || 0));
        }

        let totalPurchases = 0;
        let totalPurchaseQty = 0;
        for (const it of itemPurchasesMap.values()) {
          totalPurchases = round2(totalPurchases + Number(it.net_amount || 0));
          totalPurchaseQty = round2(totalPurchaseQty + Number(it.net_qty || 0));
        }

        return {
          itemSalesMap,
          itemPurchasesMap,
          customersMap,
          suppliersMap,
          townsMap,
          areasMap,
          totals: {
            totalSales,
            totalPurchases,
            totalSalesQty,
            totalPurchaseQty,
            totalSalesInvoices: Number(salesHeaderStats?.total_invoices || 0),
            totalPurchaseInvoices: Number(purchaseHeaderStats?.total_invoices || 0),
            activeCustomers: Number(salesHeaderStats?.active_customers || 0),
            activeSuppliers: Number(purchaseHeaderStats?.active_suppliers || 0),
          },
        };
      };

      const currentData = loadPeriodDataset(ranges.currentStart, ranges.currentEnd);
      const prevData = loadPeriodDataset(ranges.prevStart, ranges.prevEnd);

      // Total registered active Customers & Suppliers in accounts master
      const masterPartyCounts = db
        .prepare(`
          SELECT
            COUNT(CASE WHEN account_type IN ('Customer', 'Customer & Supplier') OR account_group IN ('Customer', 'Customer & Supplier') THEN 1 END) AS total_customers,
            COUNT(CASE WHEN account_type IN ('Supplier', 'Customer & Supplier') OR account_group IN ('Supplier', 'Customer & Supplier') THEN 1 END) AS total_suppliers
          FROM accounts
          WHERE main_group = 'PARTY ACCOUNTS' AND status = 'Active' AND is_system_account = 0
        `)
        .get() as { total_customers: number; total_suppliers: number };

      // 1. Build Items Sales Comparison
      const allItemSalesKeys = new Set([
        ...currentData.itemSalesMap.keys(),
        ...prevData.itemSalesMap.keys(),
      ]);
      const itemsSalesAll = Array.from(allItemSalesKeys)
        .map((key) => {
          const cur = currentData.itemSalesMap.get(key);
          const prv = prevData.itemSalesMap.get(key);
          const meta = cur || prv!;
          const delta = computeDelta(
            cur?.net_amount || 0,
            prv?.net_amount || 0,
            cur?.net_qty || 0,
            prv?.net_qty || 0,
            cur?.invoice_count || 0,
            prv?.invoice_count || 0
          );
          return {
            item_id: meta.item_id,
            item_code: meta.item_code,
            item_name: meta.item_name,
            company_name: meta.company_name,
            item_group: meta.item_group,
            packing: meta.packing,
            sale_qty: round2(cur?.sale_qty || 0),
            bonus_qty: round2(cur?.bonus_qty || 0),
            return_qty: round2(cur?.return_qty || 0),
            gross_amount: round2(cur?.gross_amount || 0),
            discount_amount: round2(cur?.discount_amount || 0),
            return_amount: round2(cur?.return_amount || 0),
            ...delta,
          };
        })
        .sort(
          (a, b) =>
            b.current_amount - a.current_amount ||
            b.current_qty - a.current_qty ||
            b.previous_amount - a.previous_amount
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 2. Build Items Purchase Comparison
      const allItemPurchaseKeys = new Set([
        ...currentData.itemPurchasesMap.keys(),
        ...prevData.itemPurchasesMap.keys(),
      ]);
      const itemsPurchaseAll = Array.from(allItemPurchaseKeys)
        .map((key) => {
          const cur = currentData.itemPurchasesMap.get(key);
          const prv = prevData.itemPurchasesMap.get(key);
          const meta = cur || prv!;
          const delta = computeDelta(
            cur?.net_amount || 0,
            prv?.net_amount || 0,
            cur?.net_qty || 0,
            prv?.net_qty || 0,
            cur?.invoice_count || 0,
            prv?.invoice_count || 0
          );
          return {
            item_id: meta.item_id,
            item_code: meta.item_code,
            item_name: meta.item_name,
            company_name: meta.company_name,
            item_group: meta.item_group,
            packing: meta.packing,
            purchase_qty: round2(cur?.purchase_qty || 0),
            bonus_qty: round2(cur?.bonus_qty || 0),
            return_qty: round2(cur?.return_qty || 0),
            gross_amount: round2(cur?.gross_amount || 0),
            discount_amount: round2(cur?.discount_amount || 0),
            return_amount: round2(cur?.return_amount || 0),
            ...delta,
          };
        })
        .sort(
          (a, b) =>
            b.current_amount - a.current_amount ||
            b.current_qty - a.current_qty ||
            b.previous_amount - a.previous_amount
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 3. Build Combined Items (Sales + Purchases) for Overall Report
      const allCombinedItemKeys = new Set([...allItemSalesKeys, ...allItemPurchaseKeys]);
      const itemsCombinedAll = Array.from(allCombinedItemKeys)
        .map((key) => {
          const curS = currentData.itemSalesMap.get(key);
          const prvS = prevData.itemSalesMap.get(key);
          const curP = currentData.itemPurchasesMap.get(key);
          const prvP = prevData.itemPurchasesMap.get(key);
          const meta = curS || curP || prvS || prvP!;
          const salesDelta = computeDelta(
            curS?.net_amount || 0,
            prvS?.net_amount || 0,
            curS?.net_qty || 0,
            prvS?.net_qty || 0,
            curS?.invoice_count || 0,
            prvS?.invoice_count || 0
          );
          const purchaseDelta = computeDelta(
            curP?.net_amount || 0,
            prvP?.net_amount || 0,
            curP?.net_qty || 0,
            prvP?.net_qty || 0,
            curP?.invoice_count || 0,
            prvP?.invoice_count || 0
          );
          return {
            item_id: meta.item_id,
            item_code: meta.item_code,
            item_name: meta.item_name,
            company_name: meta.company_name,
            item_group: meta.item_group,
            packing: meta.packing,
            sales_invoices: salesDelta.current_invoices,
            sales_qty: salesDelta.current_qty,
            prev_sales_qty: salesDelta.previous_qty,
            sales_amount: salesDelta.current_amount,
            prev_sales_amount: salesDelta.previous_amount,
            purchase_invoices: purchaseDelta.current_invoices,
            purchase_qty: purchaseDelta.current_qty,
            prev_purchase_qty: purchaseDelta.previous_qty,
            purchase_amount: purchaseDelta.current_amount,
            prev_purchase_amount: purchaseDelta.previous_amount,
            ...salesDelta,
          };
        })
        .sort(
          (a, b) =>
            b.sales_amount - a.sales_amount ||
            b.purchase_amount - a.purchase_amount ||
            b.sales_qty - a.sales_qty
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 4. Build Customers Comparison
      const allCustomerKeys = new Set([
        ...currentData.customersMap.keys(),
        ...prevData.customersMap.keys(),
      ]);
      const customersAll = Array.from(allCustomerKeys)
        .map((key) => {
          const cur = currentData.customersMap.get(key);
          const prv = prevData.customersMap.get(key);
          const meta = cur || prv!;
          const delta = computeDelta(
            cur?.net_amount || 0,
            prv?.net_amount || 0,
            cur?.net_qty || 0,
            prv?.net_qty || 0,
            cur?.invoice_count || 0,
            prv?.invoice_count || 0
          );
          return {
            account_id: meta.account_id,
            account_code: meta.account_code,
            party_name: meta.party_name,
            town_name: meta.town_name,
            area_name: meta.area_name,
            sale_qty: round2(cur?.sale_qty || 0),
            bonus_qty: round2(cur?.bonus_qty || 0),
            return_qty: round2(cur?.return_qty || 0),
            gross_amount: round2(cur?.gross_amount || 0),
            discount_amount: round2(cur?.discount_amount || 0),
            return_amount: round2(cur?.return_amount || 0),
            ...delta,
          };
        })
        .sort(
          (a, b) =>
            b.current_amount - a.current_amount ||
            b.current_qty - a.current_qty ||
            b.previous_amount - a.previous_amount
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 5. Build Suppliers Comparison
      const allSupplierKeys = new Set([
        ...currentData.suppliersMap.keys(),
        ...prevData.suppliersMap.keys(),
      ]);
      const suppliersAll = Array.from(allSupplierKeys)
        .map((key) => {
          const cur = currentData.suppliersMap.get(key);
          const prv = prevData.suppliersMap.get(key);
          const meta = cur || prv!;
          const delta = computeDelta(
            cur?.net_amount || 0,
            prv?.net_amount || 0,
            cur?.net_qty || 0,
            prv?.net_qty || 0,
            cur?.invoice_count || 0,
            prv?.invoice_count || 0
          );
          return {
            account_id: meta.account_id,
            account_code: meta.account_code,
            party_name: meta.party_name,
            town_name: meta.town_name,
            area_name: meta.area_name,
            purchase_qty: round2(cur?.purchase_qty || 0),
            bonus_qty: round2(cur?.bonus_qty || 0),
            return_qty: round2(cur?.return_qty || 0),
            gross_amount: round2(cur?.gross_amount || 0),
            discount_amount: round2(cur?.discount_amount || 0),
            return_amount: round2(cur?.return_amount || 0),
            ...delta,
          };
        })
        .sort(
          (a, b) =>
            b.current_amount - a.current_amount ||
            b.current_qty - a.current_qty ||
            b.previous_amount - a.previous_amount
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 6. Build Town-wise Performance Comparison
      const allTownKeys = new Set([
        ...currentData.townsMap.keys(),
        ...prevData.townsMap.keys(),
      ]);
      const townsAll = Array.from(allTownKeys)
        .map((key) => {
          const cur = currentData.townsMap.get(key);
          const prv = prevData.townsMap.get(key);
          const meta = cur || prv!;
          const salesDelta = computeDelta(
            cur?.net_sales || 0,
            prv?.net_sales || 0,
            cur?.sales_qty || 0,
            prv?.sales_qty || 0,
            cur?.sales_invoices || 0,
            prv?.sales_invoices || 0
          );
          const purchaseDelta = computeDelta(
            cur?.net_purchases || 0,
            prv?.net_purchases || 0,
            cur?.purchase_qty || 0,
            prv?.purchase_qty || 0,
            cur?.purchase_invoices || 0,
            prv?.purchase_invoices || 0
          );
          return {
            town_name: meta.town_name,
            customer_count: Number(cur?.customer_count || 0),
            supplier_count: Number(cur?.supplier_count || 0),
            sales_invoices: salesDelta.current_invoices,
            prev_sales_invoices: salesDelta.previous_invoices,
            sales_qty: salesDelta.current_qty,
            prev_sales_qty: salesDelta.previous_qty,
            net_sales: salesDelta.current_amount,
            prev_net_sales: salesDelta.previous_amount,
            purchase_invoices: purchaseDelta.current_invoices,
            prev_purchase_invoices: purchaseDelta.previous_invoices,
            purchase_qty: purchaseDelta.current_qty,
            prev_purchase_qty: purchaseDelta.previous_qty,
            net_purchases: purchaseDelta.current_amount,
            prev_net_purchases: purchaseDelta.previous_amount,
            sales_comparison: salesDelta,
            purchase_comparison: purchaseDelta,
            ...salesDelta,
          };
        })
        .sort(
          (a, b) =>
            b.net_sales + b.net_purchases - (a.net_sales + a.net_purchases) ||
            b.net_sales - a.net_sales
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      // 7. Build Area-wise Performance Comparison
      const allAreaKeys = new Set([
        ...currentData.areasMap.keys(),
        ...prevData.areasMap.keys(),
      ]);
      const areasAll = Array.from(allAreaKeys)
        .map((key) => {
          const cur = currentData.areasMap.get(key);
          const prv = prevData.areasMap.get(key);
          const meta = cur || prv!;
          const salesDelta = computeDelta(
            cur?.net_sales || 0,
            prv?.net_sales || 0,
            cur?.sales_qty || 0,
            prv?.sales_qty || 0,
            cur?.sales_invoices || 0,
            prv?.sales_invoices || 0
          );
          const purchaseDelta = computeDelta(
            cur?.net_purchases || 0,
            prv?.net_purchases || 0,
            cur?.purchase_qty || 0,
            prv?.purchase_qty || 0,
            cur?.purchase_invoices || 0,
            prv?.purchase_invoices || 0
          );
          return {
            area_name: meta.area_name,
            town_name: meta.town_name,
            customer_count: Number(cur?.customer_count || 0),
            supplier_count: Number(cur?.supplier_count || 0),
            sales_invoices: salesDelta.current_invoices,
            prev_sales_invoices: salesDelta.previous_invoices,
            sales_qty: salesDelta.current_qty,
            prev_sales_qty: salesDelta.previous_qty,
            net_sales: salesDelta.current_amount,
            prev_net_sales: salesDelta.previous_amount,
            purchase_invoices: purchaseDelta.current_invoices,
            prev_purchase_invoices: purchaseDelta.previous_invoices,
            purchase_qty: purchaseDelta.current_qty,
            prev_purchase_qty: purchaseDelta.previous_qty,
            net_purchases: purchaseDelta.current_amount,
            prev_net_purchases: purchaseDelta.previous_amount,
            sales_comparison: salesDelta,
            purchase_comparison: purchaseDelta,
            ...salesDelta,
          };
        })
        .sort(
          (a, b) =>
            b.net_sales + b.net_purchases - (a.net_sales + a.net_purchases) ||
            b.net_sales - a.net_sales
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      const applyRankSlice = <T>(arr: T[]): T[] =>
        rankingLimit > 0 ? arr.slice(0, rankingLimit) : arr;

      const salesSummaryComparison = computeDelta(
        currentData.totals.totalSales,
        prevData.totals.totalSales,
        currentData.totals.totalSalesQty,
        prevData.totals.totalSalesQty,
        currentData.totals.totalSalesInvoices,
        prevData.totals.totalSalesInvoices
      );

      const purchaseSummaryComparison = computeDelta(
        currentData.totals.totalPurchases,
        prevData.totals.totalPurchases,
        currentData.totals.totalPurchaseQty,
        prevData.totals.totalPurchaseQty,
        currentData.totals.totalPurchaseInvoices,
        prevData.totals.totalPurchaseInvoices
      );

      return res.json({
        success: true,
        reportType,
        period: ranges,
        ranking: rankingLimit === 0 ? 'all' : String(rankingLimit),
        summary: {
          totalSales: currentData.totals.totalSales,
          prevTotalSales: prevData.totals.totalSales,
          totalPurchases: currentData.totals.totalPurchases,
          prevTotalPurchases: prevData.totals.totalPurchases,
          totalSalesQty: currentData.totals.totalSalesQty,
          prevTotalSalesQty: prevData.totals.totalSalesQty,
          totalPurchaseQty: currentData.totals.totalPurchaseQty,
          prevTotalPurchaseQty: prevData.totals.totalPurchaseQty,
          totalSalesInvoices: currentData.totals.totalSalesInvoices,
          prevTotalSalesInvoices: prevData.totals.totalSalesInvoices,
          totalPurchaseInvoices: currentData.totals.totalPurchaseInvoices,
          prevTotalPurchaseInvoices: prevData.totals.totalPurchaseInvoices,
          activeCustomers: currentData.totals.activeCustomers,
          prevActiveCustomers: prevData.totals.activeCustomers,
          activeSuppliers: currentData.totals.activeSuppliers,
          prevActiveSuppliers: prevData.totals.activeSuppliers,
          totalCustomers: Number(masterPartyCounts?.total_customers || 0),
          totalSuppliers: Number(masterPartyCounts?.total_suppliers || 0),
          salesComparison: salesSummaryComparison,
          purchaseComparison: purchaseSummaryComparison,
        },
        ranked: {
          itemsSales: applyRankSlice(itemsSalesAll),
          itemsPurchase: applyRankSlice(itemsPurchaseAll),
          itemsCombined: applyRankSlice(itemsCombinedAll),
          customers: applyRankSlice(customersAll),
          suppliers: applyRankSlice(suppliersAll),
          towns: applyRankSlice(townsAll),
          areas: applyRankSlice(areasAll),
        },
        overall: {
          itemsSales: itemsSalesAll,
          itemsPurchase: itemsPurchaseAll,
          itemsCombined: itemsCombinedAll,
          customers: customersAll,
          suppliers: suppliersAll,
          towns: townsAll,
          areas: areasAll,
        },
      });
    }

    res.status(400).json({ success: false, error: `Unknown report type: ${reportType}` });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: msg });
  }
});

// ============================================================================
// SALES INVOICE EXCEL IMPORT — PREVIEW & TRANSACTIONAL COMMIT
// ============================================================================

export interface SalesExcelImportLineValidation {
  rowNumber: number;
  rawItemCode: string;
  rawItemName: string;
  matchedItemId: number | null;
  matchedItemCode: string;
  matchedItemName: string;
  matchedVariantId: number | null;
  matchedVariantCode: string | null;
  matchedVariantName: string | null;
  matchedBy: 'code' | 'name' | 'unmatched';
  packing: string;
  unitsPerPack: number;
  batchNumber: string;
  expiryDate: string;
  quantity: number;
  looseQuantity: number;
  bonusQuantity: number;
  totalUnits: number;
  availablePacks: number;
  availableUnits: number;
  unitPrice: number;
  looseRate: number;
  grossAmount: number;
  discount1Percent: number;
  discount2Percent: number;
  discountPercent: number;
  discountAmount: number;
  taxableAmount: number;
  taxType: ItemTaxType;
  taxValue: number;
  taxPercent: number;
  taxAmount: number;
  calculatedNetAmount: number;
  excelNetAmount: number | null;
  remarks: string;
  errors: string[];
  hasMissingItem: boolean;
  hasInvalidQuantity: boolean;
  hasInvalidValue: boolean;
}

export interface SalesExcelImportInvoiceValidation {
  index: number;
  invoiceNumber: string;
  willAutoAllocateNumber: boolean;
  rawInvoiceDate: string;
  normalizedInvoiceDate: string;
  rawCustomerCode: string;
  rawCustomerName: string;
  matchedCustomerId: number | null;
  matchedCustomerCode: string;
  matchedCustomerName: string;
  customerMatchedBy: 'code' | 'name' | 'walk_in_default' | 'unmatched';
  invoiceType: 'Retail' | 'Wholesale';
  paymentMode: 'Cash' | 'Credit' | 'Partial' | 'Bank';
  salesman: string;
  remarks: string;
  lines: SalesExcelImportLineValidation[];
  calculatedGrossTotal: number;
  calculatedItemDiscountTotal: number;
  invoiceDiscountAmount: number;
  calculatedDiscountTotal: number;
  calculatedTaxTotal: number;
  advanceTaxAmount: number;
  calculatedNetTotal: number;
  excelNetTotal: number | null;
  paidAmount: number;
  balanceAmount: number;
  status: 'valid' | 'duplicate' | 'invalid';
  isDuplicate: boolean;
  duplicateReason: string | null;
  hasMissingCustomer: boolean;
  hasMissingItems: boolean;
  hasInvalidQuantities: boolean;
  hasInvalidValues: boolean;
  hasTotalMismatch: boolean;
  errors: string[];
  warnings: string[];
}

function parseFiniteNumOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const cleaned = String(val).replace(/,/g, '').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function stripTrailingRemarksFromExportedItemName(rawName: string, rawRemarks?: string): string {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return '';
  const rem = String(rawRemarks || '').trim();
  if (rem && trimmed.toLowerCase().endsWith(` (${rem.toLowerCase()})`)) {
    return trimmed.slice(0, trimmed.length - (` (${rem})`).length).trim();
  }
  return trimmed;
}

function normalizePaymentModeInput(rawMode: unknown, paidAmount: number, netTotal: number): {
  mode: 'Cash' | 'Credit' | 'Partial' | 'Bank';
  isValid: boolean;
} {
  const s = String(rawMode ?? '').trim();
  if (!s) {
    if (netTotal > 0 && paidAmount <= 0) return { mode: 'Credit', isValid: true };
    if (netTotal > 0 && paidAmount > 0 && paidAmount < netTotal - 0.01) return { mode: 'Partial', isValid: true };
    return { mode: 'Cash', isValid: true };
  }
  const lower = s.toLowerCase();
  if (lower === 'cash') return { mode: 'Cash', isValid: true };
  if (lower === 'credit') return { mode: 'Credit', isValid: true };
  if (lower === 'partial' || lower === 'part') return { mode: 'Partial', isValid: true };
  if (lower === 'bank' || lower === 'online' || lower === 'transfer' || lower === 'cheque') {
    return { mode: 'Bank', isValid: true };
  }
  return { mode: 'Cash', isValid: false };
}

function validateAndBuildSalesImportPreview(rawInvoices: Array<Record<string, unknown>>) {
  const db = getDatabase();
  const todayIso = getPakistanDateISO();

  const companySettingsRow = db
    .prepare('SELECT allow_negative_stock, batch_wise_sales FROM company_settings ORDER BY id ASC LIMIT 1')
    .get() as { allow_negative_stock?: number; batch_wise_sales?: number } | undefined;
  const allowNegativeStock =
    companySettingsRow && companySettingsRow.allow_negative_stock !== undefined
      ? Number(companySettingsRow.allow_negative_stock) === 1
      : true;
  const batchWiseSales =
    companySettingsRow && companySettingsRow.batch_wise_sales !== undefined
      ? Number(companySettingsRow.batch_wise_sales) !== 0
      : true;

  // Preload accounts (customers + walk-in) for fast code-first, name-second matching
  const accountRows = db
    .prepare(`
      SELECT id, account_code, account_name, main_group, account_group, account_type, status, filer_status
      FROM accounts
      ORDER BY id ASC
    `)
    .all() as Array<{
      id: number;
      account_code: string;
      account_name: string;
      main_group: string;
      account_group: string;
      account_type?: string;
      status?: string;
      filer_status?: string;
    }>;

  const customerAccountsByCode = new Map<string, (typeof accountRows)[0]>();
  const customerAccountsByName = new Map<string, (typeof accountRows)[0]>();
  const allAccountsByCode = new Map<string, (typeof accountRows)[0]>();
  const allAccountsByName = new Map<string, (typeof accountRows)[0]>();

  for (const acc of accountRows) {
    const codeKey = String(acc.account_code || '').trim().toLowerCase();
    const nameKey = String(acc.account_name || '').trim().toLowerCase();
    if (codeKey && !allAccountsByCode.has(codeKey)) allAccountsByCode.set(codeKey, acc);
    if (nameKey && !allAccountsByName.has(nameKey)) allAccountsByName.set(nameKey, acc);

    const accGroupLower = String(acc.account_group || '').trim().toLowerCase();
    const accTypeLower = String(acc.account_type || '').trim().toLowerCase();
    const isCustomerOrParty =
      accGroupLower === 'customer' ||
      accGroupLower === 'customer & supplier' ||
      accTypeLower === 'customer' ||
      String(acc.main_group || '').toUpperCase() === 'PARTY ACCOUNTS' ||
      codeKey === 'cus-1001';
    if (isCustomerOrParty) {
      if (codeKey && !customerAccountsByCode.has(codeKey)) customerAccountsByCode.set(codeKey, acc);
      if (nameKey && !customerAccountsByName.has(nameKey)) customerAccountsByName.set(nameKey, acc);
    }
  }

  // Ensure default Walk-in Cash Customer account exists
  const walkInAccountId = getSystemAccountId('CUS-1001');
  const walkInAccount =
    accountRows.find((a) => a.id === walkInAccountId) ||
    (db.prepare('SELECT id, account_code, account_name FROM accounts WHERE id = ?').get(walkInAccountId) as {
      id: number;
      account_code: string;
      account_name: string;
    });

  // Preload items and variants for code-first, name-second matching
  const itemRows = db.prepare('SELECT * FROM items ORDER BY id ASC').all() as Array<Record<string, unknown>>;
  const variantRows = db
    .prepare("SELECT * FROM item_variants WHERE LOWER(COALESCE(status, 'active')) != 'inactive' ORDER BY id ASC")
    .all() as Array<Record<string, unknown>>;

  const itemsById = new Map<number, Record<string, unknown>>();
  const itemsByCode = new Map<string, Record<string, unknown>>();
  const itemsByName = new Map<string, Record<string, unknown>>();

  for (const item of itemRows) {
    const id = Number(item.id);
    itemsById.set(id, item);
    const codeKey = String(item.item_code || '').trim().toLowerCase();
    const nameKey = String(item.item_name || '').trim().toLowerCase();
    if (codeKey && !itemsByCode.has(codeKey)) itemsByCode.set(codeKey, item);
    if (nameKey && !itemsByName.has(nameKey)) itemsByName.set(nameKey, item);
  }

  const variantsByCode = new Map<string, Record<string, unknown>>();
  const variantsByName = new Map<string, Record<string, unknown>>();
  for (const v of variantRows) {
    const vCode = String(v.variant_code || '').trim().toLowerCase();
    const vName = String(v.variant_name || '').trim().toLowerCase();
    if (vCode && !variantsByCode.has(vCode)) variantsByCode.set(vCode, v);
    if (vName && !variantsByName.has(vName)) variantsByName.set(vName, v);
  }

  // Track cumulative stock units requested across valid invoices in this import batch
  const cumulativeRequestedUnitsByItemVariant = new Map<string, number>();
  const seenInvoiceNumbersInFile = new Map<string, number>();

  const previewInvoices: SalesExcelImportInvoiceValidation[] = [];

  for (let i = 0; i < rawInvoices.length; i++) {
    const rawInv = rawInvoices[i] || {};
    const invoiceErrors: string[] = [];
    const invoiceWarnings: string[] = [];

    let hasMissingCustomer = false;
    let hasMissingItems = false;
    let hasInvalidQuantities = false;
    let hasInvalidValues = false;
    let hasTotalMismatch = false;
    let isDuplicate = false;
    let duplicateReason: string | null = null;

    const rawInvoiceNumber = String(rawInv.invoice_number ?? '').trim();
    const willAutoAllocateNumber = !rawInvoiceNumber;

    // 1. Duplicate Invoice Number Check (Database + In-File)
    if (rawInvoiceNumber) {
      const upperInv = rawInvoiceNumber.toUpperCase();
      const firstFileIdx = seenInvoiceNumbersInFile.get(upperInv);
      if (firstFileIdx !== undefined) {
        isDuplicate = true;
        duplicateReason = `Duplicate invoice number "${rawInvoiceNumber}" appears multiple times in this Excel file (first seen at Invoice #${firstFileIdx + 1}).`;
      } else {
        seenInvoiceNumbersInFile.set(upperInv, i);
        const existingInDb = db
          .prepare('SELECT id, invoice_number, invoice_date, customer_name FROM sales WHERE UPPER(TRIM(invoice_number)) = ? LIMIT 1')
          .get(upperInv) as { id: number; invoice_number: string; invoice_date: string; customer_name: string } | undefined;
        if (existingInDb) {
          isDuplicate = true;
          duplicateReason = `Invoice "${existingInDb.invoice_number}" already exists in the database (Date: ${existingInDb.invoice_date}, Customer: ${existingInDb.customer_name}).`;
        }
      }
    }

    // 2. Validate & Normalize Invoice Date
    const rawInvoiceDate = String(rawInv.invoice_date ?? '').trim();
    let normalizedInvoiceDate = todayIso;
    if (!rawInvoiceDate) {
      normalizedInvoiceDate = todayIso;
      invoiceWarnings.push(`Invoice Date was empty; defaulting to ${todayIso}.`);
    } else {
      // Check if rawInvoiceDate is parseable into YYYY-MM-DD
      const parsedDate = normalizeInvoiceDateKey(rawInvoiceDate);
      const isRecognizedFormat =
        /^\d{4}-\d{2}-\d{2}/.test(rawInvoiceDate) ||
        /^\d{1,2}[-/][A-Za-z]{3}[-/]\d{4}$/.test(rawInvoiceDate) ||
        /^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(rawInvoiceDate) ||
        !Number.isNaN(new Date(rawInvoiceDate).getTime());
      if (!isRecognizedFormat) {
        hasInvalidValues = true;
        invoiceErrors.push(`Invalid Invoice Date "${rawInvoiceDate}". Expected YYYY-MM-DD or DD-MMM-YYYY.`);
      } else {
        normalizedInvoiceDate = parsedDate;
      }
    }

    // Check period lock
    try {
      assertPeriodOpen(normalizedInvoiceDate, 'import a Sales Invoice');
    } catch (periodErr: unknown) {
      hasInvalidValues = true;
      invoiceErrors.push(periodErr instanceof Error ? periodErr.message : String(periodErr));
    }

    // 3. Match Customer (Code first, then Name)
    const rawCustomerCode = String(rawInv.customer_code ?? '').trim();
    const rawCustomerName = String(rawInv.customer_name ?? '').trim();

    let matchedCustomerId: number | null = null;
    let matchedCustomerCode = '';
    let matchedCustomerName = '';
    let customerMatchedBy: 'code' | 'name' | 'walk_in_default' | 'unmatched' = 'unmatched';

    // Sometimes exported files put "CUS-1005 - City Pharmacy" or a code inside customer_name
    let extractedCodeFromCustomerName = '';
    let extractedNameFromCombo = '';
    const comboMatch = rawCustomerName.match(/^([A-Za-z]{2,5}-\d{3,6})\s*[-:]\s*(.+)$/);
    if (comboMatch) {
      extractedCodeFromCustomerName = comboMatch[1].trim();
      extractedNameFromCombo = comboMatch[2].trim();
    }

    const codeCandidates = [rawCustomerCode, extractedCodeFromCustomerName, rawCustomerName]
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    for (const codeCand of codeCandidates) {
      const found = customerAccountsByCode.get(codeCand) || allAccountsByCode.get(codeCand);
      if (found) {
        matchedCustomerId = found.id;
        matchedCustomerCode = found.account_code;
        matchedCustomerName = found.account_name;
        customerMatchedBy = 'code';
        break;
      }
    }

    if (!matchedCustomerId && (rawCustomerName || extractedNameFromCombo)) {
      const nameCandidates = [rawCustomerName, extractedNameFromCombo]
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      for (const nameCand of nameCandidates) {
        const found = customerAccountsByName.get(nameCand) || allAccountsByName.get(nameCand);
        if (found) {
          matchedCustomerId = found.id;
          matchedCustomerCode = found.account_code;
          matchedCustomerName = found.account_name;
          customerMatchedBy = 'name';
          break;
        }
      }
    }

    if (!matchedCustomerId) {
      const isWalkInAlias =
        (!rawCustomerCode && !rawCustomerName) ||
        ['walk-in', 'walk in', 'walk-in customer', 'walk-in cash customer', 'cash customer', 'counter sale'].includes(
          rawCustomerName.toLowerCase()
        );
      if (isWalkInAlias && !rawCustomerCode) {
        matchedCustomerId = walkInAccount.id;
        matchedCustomerCode = walkInAccount.account_code;
        matchedCustomerName = walkInAccount.account_name;
        customerMatchedBy = 'walk_in_default';
      } else {
        hasMissingCustomer = true;
        const label = [rawCustomerCode ? `Code "${rawCustomerCode}"` : '', rawCustomerName ? `Name "${rawCustomerName}"` : '']
          .filter(Boolean)
          .join(' / ');
        invoiceErrors.push(`Missing Customer: No existing customer account matched ${label}.`);
      }
    }

    const rawInvoiceType = String(rawInv.invoice_type || 'Retail').trim();
    const invoiceType: 'Retail' | 'Wholesale' =
      rawInvoiceType.toLowerCase() === 'wholesale' ? 'Wholesale' : 'Retail';
    const salesman = String(rawInv.salesman || 'Counter Pharmacist').trim() || 'Counter Pharmacist';
    const remarks = String(rawInv.remarks || '').trim();

    // 4. Validate Line Items (Code first, then Name)
    const rawLines = Array.isArray(rawInv.items) ? (rawInv.items as Array<Record<string, unknown>>) : [];
    if (rawLines.length === 0) {
      hasInvalidQuantities = true;
      invoiceErrors.push('Invoice has no line items.');
    }

    const validatedLines: SalesExcelImportLineValidation[] = [];
    let calculatedGrossTotal = 0;
    let calculatedItemDiscountTotal = 0;
    let calculatedLineTaxTotal = 0;

    for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
      const rawLine = rawLines[lineIdx] || {};
      const rowNumber = Number(rawLine.row_number || lineIdx + 1);
      const lineErrors: string[] = [];
      let lineMissingItem = false;
      let lineInvalidQty = false;
      let lineInvalidVal = false;

      const rawItemCode = String(rawLine.item_code ?? '').trim();
      const rawItemName = String(rawLine.item_name ?? '').trim();
      const lineRemarks = String(rawLine.remarks ?? '').trim();
      const strippedItemName = stripTrailingRemarksFromExportedItemName(rawItemName, lineRemarks);

      let matchedItemRow: Record<string, unknown> | undefined;
      let matchedVariantRow: Record<string, unknown> | undefined;
      let matchedBy: 'code' | 'name' | 'unmatched' = 'unmatched';

      // Match by code first (item_code or variant_code)
      if (rawItemCode) {
        const codeKey = rawItemCode.toLowerCase();
        const foundItem = itemsByCode.get(codeKey);
        if (foundItem) {
          matchedItemRow = foundItem;
          matchedBy = 'code';
        } else {
          const foundVar = variantsByCode.get(codeKey);
          if (foundVar) {
            matchedVariantRow = foundVar;
            matchedItemRow = itemsById.get(Number(foundVar.parent_item_id));
            if (matchedItemRow) matchedBy = 'code';
          }
        }
      }

      // Then match by name (exact item_name, stripped item_name without trailing "(remarks)", or variant_name)
      if (!matchedItemRow && (rawItemName || strippedItemName)) {
        const nameCandidates = [rawItemName, strippedItemName];
        // Also check if rawItemName ends with parenthetical remarks when remarks column wasn't separate
        const parenMatch = rawItemName.match(/^(.+?)\s*\(([^)]+)\)$/);
        if (parenMatch) {
          nameCandidates.push(parenMatch[1].trim());
        }
        for (const cand of nameCandidates) {
          const key = cand.trim().toLowerCase();
          if (!key) continue;
          const foundItem = itemsByName.get(key);
          if (foundItem) {
            matchedItemRow = foundItem;
            matchedBy = 'name';
            break;
          }
          const foundVar = variantsByName.get(key);
          if (foundVar) {
            matchedVariantRow = foundVar;
            matchedItemRow = itemsById.get(Number(foundVar.parent_item_id));
            if (matchedItemRow) {
              matchedBy = 'name';
              break;
            }
          }
        }
      }

      if (!matchedItemRow) {
        lineMissingItem = true;
        hasMissingItems = true;
        const itemLabel = [rawItemCode ? `Code "${rawItemCode}"` : '', rawItemName ? `Name "${rawItemName}"` : '']
          .filter(Boolean)
          .join(' / ');
        lineErrors.push(`Row #${rowNumber}: Missing Item — no item in database matched ${itemLabel || 'blank item'}.`);
      }

      const matchedItemId = matchedItemRow ? Number(matchedItemRow.id) : null;
      const matchedItemCode = matchedItemRow ? String(matchedItemRow.item_code || '') : '';
      const matchedItemName = matchedItemRow ? String(matchedItemRow.item_name || '') : '';
      const matchedVariantId = matchedVariantRow ? Number(matchedVariantRow.id) : null;
      const matchedVariantCode = matchedVariantRow ? String(matchedVariantRow.variant_code || '') || null : null;
      const matchedVariantName = matchedVariantRow ? String(matchedVariantRow.variant_name || '') || null : null;
      const variantKey = matchedVariantId || 0;
      const useVarCustom = Boolean(matchedVariantRow && Number(matchedVariantRow.use_parent_pricing ?? 1) === 0);

      const parsedPacking = matchedItemRow
        ? parsePacking(
            String(rawLine.packing || matchedVariantRow?.packing || matchedItemRow.packing || '1x1'),
            matchedVariantRow?.packing ? null : matchedItemRow
          )
        : { packing: String(rawLine.packing || '1x1'), unitsPerPack: 1, stripsPerBox: 1 };

      // Validate Quantities
      const qtyNum = parseFiniteNumOrNull(rawLine.quantity);
      const looseQtyNum =
        rawLine.loose_quantity !== undefined && rawLine.loose_quantity !== null && rawLine.loose_quantity !== ''
          ? parseFiniteNumOrNull(rawLine.loose_quantity)
          : 0;
      const bonusQtyNum =
        rawLine.bonus_quantity !== undefined && rawLine.bonus_quantity !== null && rawLine.bonus_quantity !== ''
          ? parseFiniteNumOrNull(rawLine.bonus_quantity)
          : 0;

      if (qtyNum === null && (looseQtyNum === null || looseQtyNum === 0)) {
        lineInvalidQty = true;
        hasInvalidQuantities = true;
        lineErrors.push(`Row #${rowNumber}: Invalid or non-numeric Quantity "${rawLine.quantity ?? ''}".`);
      } else if (
        (qtyNum !== null && qtyNum < 0) ||
        (looseQtyNum !== null && looseQtyNum < 0) ||
        (bonusQtyNum !== null && bonusQtyNum < 0)
      ) {
        lineInvalidQty = true;
        hasInvalidQuantities = true;
        lineErrors.push(`Row #${rowNumber}: Quantity, Loose Quantity, and Bonus cannot be negative in Excel import.`);
      }

      const quantity = round2(Math.max(0, qtyNum ?? 0));
      const looseQuantity = round2(Math.max(0, looseQtyNum ?? 0));
      const bonusQuantity = round2(Math.max(0, bonusQtyNum ?? 0));
      const totalUnits = round2((quantity + bonusQuantity) * parsedPacking.unitsPerPack + looseQuantity);

      if (!lineInvalidQty && quantity === 0 && looseQuantity === 0 && bonusQuantity === 0) {
        lineInvalidQty = true;
        hasInvalidQuantities = true;
        lineErrors.push(`Row #${rowNumber}: Quantity cannot be zero.`);
      }

      // Validate Sale Rate
      const baseWholesale = matchedItemRow
        ? useVarCustom
          ? Number(
              matchedVariantRow?.wholesale_price ||
                matchedVariantRow?.trade_price ||
                matchedVariantRow?.retail_price ||
                matchedItemRow.wholesale_price ||
                matchedItemRow.trade_price ||
                matchedItemRow.retail_price ||
                0
            )
          : Number(matchedItemRow.wholesale_price || matchedItemRow.trade_price || matchedItemRow.retail_price || 0)
        : 0;
      const baseRetail = matchedItemRow
        ? useVarCustom
          ? Number(matchedVariantRow?.retail_price || matchedItemRow.retail_price || 0)
          : Number(matchedItemRow.retail_price || 0)
        : 0;
      const defaultRate = invoiceType === 'Wholesale' ? round2(baseWholesale) : round2(baseRetail);

      const hasRateInput = rawLine.unit_price !== undefined && rawLine.unit_price !== null && rawLine.unit_price !== '';
      const parsedRate = hasRateInput ? parseFiniteNumOrNull(rawLine.unit_price) : defaultRate;
      if (parsedRate === null || parsedRate < 0) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(`Row #${rowNumber}: Invalid Sale Rate "${rawLine.unit_price ?? ''}".`);
      }
      const unitPrice = round2(Math.max(0, parsedRate ?? 0));

      const defaultLooseRate = round2(unitPrice / Math.max(1, parsedPacking.unitsPerPack));
      const hasLooseRateInput =
        rawLine.loose_rate !== undefined && rawLine.loose_rate !== null && rawLine.loose_rate !== '';
      const parsedLooseRate = hasLooseRateInput ? parseFiniteNumOrNull(rawLine.loose_rate) : defaultLooseRate;
      if (parsedLooseRate === null || parsedLooseRate < 0) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(`Row #${rowNumber}: Invalid Loose Rate "${rawLine.loose_rate ?? ''}".`);
      }
      const looseRate =
        parsedLooseRate !== null && parsedLooseRate > 0 ? round2(parsedLooseRate) : defaultLooseRate;

      const grossAmount = round2(quantity * unitPrice + looseQuantity * looseRate);

      // Validate Line Discounts (supports Discount 1 %, Discount 2 %, Discount %, or flat Discount amount)
      const d1Raw = parseFiniteNumOrNull(rawLine.discount_1_percent);
      const d2Raw = parseFiniteNumOrNull(rawLine.discount_2_percent);
      const dPctRaw = parseFiniteNumOrNull(rawLine.discount_percent);
      const dAmtRaw = parseFiniteNumOrNull(rawLine.discount_amount);

      if (
        (d1Raw !== null && (d1Raw < 0 || d1Raw > 100)) ||
        (d2Raw !== null && (d2Raw < 0 || d2Raw > 100)) ||
        (dPctRaw !== null && (dPctRaw < 0 || dPctRaw > 100))
      ) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(`Row #${rowNumber}: Discount percentage must be between 0% and 100%.`);
      }
      if (dAmtRaw !== null && (dAmtRaw < 0 || dAmtRaw > grossAmount + 0.05)) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(
          `Row #${rowNumber}: Discount Amount (${dAmtRaw}) cannot be negative or exceed Gross Amount (${grossAmount}).`
        );
      }

      const d1Input = d1Raw !== null || d2Raw !== null ? clampDiscountPercent(d1Raw ?? 0) : clampDiscountPercent(dPctRaw ?? 0);
      const d2Input = d1Raw !== null || d2Raw !== null ? clampDiscountPercent(d2Raw ?? 0) : 0;

      const seqDisc = calculateSequentialLineDiscount({
        originalRate: unitPrice,
        looseRate,
        grossAmount,
        discount1Percent: d1Input,
        discount2Percent: d2Input,
      });

      const discount1Percent = seqDisc.discount_1_percent;
      const discount2Percent = seqDisc.discount_2_percent;
      let discountPercent = seqDisc.effective_discount_percent;
      let discountAmount = seqDisc.discount_amount;
      let taxableAmount = seqDisc.taxable_amount;

      if (dAmtRaw !== null && dAmtRaw >= 0 && dAmtRaw <= grossAmount + 0.05) {
        // Use exact flat discount amount from Excel when provided (or when exported Excel rounded discount)
        if ((d1Input === 0 && d2Input === 0) || Math.abs(dAmtRaw - discountAmount) <= 1.0) {
          discountAmount = round2(Math.min(grossAmount, Math.max(0, dAmtRaw)));
          taxableAmount = round2(grossAmount - discountAmount);
          discountPercent = grossAmount > 0 ? round2((discountAmount / grossAmount) * 100) : 0;
        }
      }

      // Validate Line Tax (supports Tax % or flat Tax amount)
      const taxPctRaw = parseFiniteNumOrNull(rawLine.tax_percent);
      const taxAmtRaw = parseFiniteNumOrNull(rawLine.tax_amount);

      if (taxPctRaw !== null && (taxPctRaw < 0 || taxPctRaw > 100)) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(`Row #${rowNumber}: Tax percentage must be between 0% and 100%.`);
      }
      if (taxAmtRaw !== null && taxAmtRaw < 0) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        lineErrors.push(`Row #${rowNumber}: Tax Amount cannot be negative.`);
      }

      const baseTaxCfg = matchedItemRow
        ? useVarCustom
          ? resolveItemTaxConfig({
              tax_type: (matchedVariantRow?.tax_type ?? matchedItemRow.tax_type) as string | undefined,
              tax_value: (matchedVariantRow?.tax_value ??
                matchedVariantRow?.tax_percent ??
                matchedItemRow.tax_value ??
                matchedItemRow.tax_percent ??
                0) as number,
              tax_percent: (matchedVariantRow?.tax_percent ?? matchedItemRow.tax_percent ?? 0) as number,
            })
          : resolveItemTaxConfig({
              tax_type: matchedItemRow.tax_type as string | undefined,
              tax_value: (matchedItemRow.tax_value ?? matchedItemRow.tax_percent ?? 0) as number,
              tax_percent: (matchedItemRow.tax_percent ?? 0) as number,
            })
        : { tax_type: 'percentage' as ItemTaxType, tax_value: 0, tax_percent: 0 };

      let taxType: ItemTaxType = baseTaxCfg.tax_type;
      let taxValue = baseTaxCfg.tax_value;
      let taxPercent = baseTaxCfg.tax_percent;

      // In Excel imports, if neither Tax % nor Tax Amount is provided (or both are 0), keep tax at 0 unless specified
      if (taxPctRaw !== null) {
        taxType = 'percentage';
        taxValue = round2(Math.max(0, taxPctRaw));
        taxPercent = taxValue;
      } else if (taxAmtRaw !== null) {
        taxType = 'percentage';
        taxValue = grossAmount > 0 ? round2((Math.max(0, taxAmtRaw) / grossAmount) * 100) : 0;
        taxPercent = taxValue;
      } else if (rawLine.use_item_default_tax !== true) {
        taxType = 'percentage';
        taxValue = 0;
        taxPercent = 0;
      }

      let taxAmount = calculateLineTax({
        grossAmount,
        quantity,
        looseQuantity,
        unitsPerPack: parsedPacking.unitsPerPack,
        taxType,
        taxValue,
        taxPercent,
      });

      if (taxAmtRaw !== null && taxAmtRaw >= 0) {
        if (taxPctRaw === null || Math.abs(taxAmtRaw - taxAmount) <= 1.0) {
          taxAmount = round2(taxAmtRaw);
        } else {
          lineInvalidVal = true;
          hasInvalidValues = true;
          lineErrors.push(
            `Row #${rowNumber}: Tax Amount (${taxAmtRaw}) does not match Tax ${taxPctRaw}% on Gross ${grossAmount} (expected ${taxAmount}).`
          );
        }
      }

      const calculatedNetAmount = round2(grossAmount + taxAmount - discountAmount);
      const excelNetAmount = parseFiniteNumOrNull(rawLine.net_amount);

      if (excelNetAmount !== null && Math.abs(excelNetAmount - calculatedNetAmount) > 1.0) {
        lineInvalidVal = true;
        hasInvalidValues = true;
        hasTotalMismatch = true;
        lineErrors.push(
          `Row #${rowNumber}: Line Net Amount mismatch — Excel has ${round2(excelNetAmount)}, but calculated (Gross ${grossAmount} - Disc ${discountAmount} + Tax ${taxAmount}) is ${calculatedNetAmount}.`
        );
      }

      // Check Batch & FIFO Stock Eligibility
      let availablePacks = 0;
      let availableUnits = 0;
      let resolvedBatchNumber = String(rawLine.batch_number || '').trim();
      let resolvedExpiryDate = String(rawLine.expiry_date || '').trim();

      if (matchedItemId) {
        if (batchWiseSales && resolvedBatchNumber) {
          const explicitBatch = db
            .prepare('SELECT * FROM inventory WHERE item_id = ? AND COALESCE(variant_key, 0) = ? AND batch_number = ?')
            .get(matchedItemId, variantKey, resolvedBatchNumber) as Record<string, unknown> | undefined;
          if (explicitBatch && totalUnits > 0) {
            if (Number(explicitBatch.is_blocked || 0) === 1) {
              lineInvalidQty = true;
              hasInvalidQuantities = true;
              lineErrors.push(
                `Row #${rowNumber}: Batch "${resolvedBatchNumber}" for "${matchedItemName}" is Blocked and cannot be sold.`
              );
            }
            const expStr = String(explicitBatch.expiry_date || '').slice(0, 10);
            if (expStr && /^\d{4}-\d{2}-\d{2}$/.test(expStr) && expStr < todayIso) {
              lineInvalidQty = true;
              hasInvalidQuantities = true;
              lineErrors.push(
                `Row #${rowNumber}: Batch "${resolvedBatchNumber}" for "${matchedItemName}" is Expired (${expStr}).`
              );
            }
          }
        }

        const itemTotalEligibleRow = db
          .prepare(`
            SELECT
              COALESCE(SUM(total_stock_units), 0) AS total_units,
              COALESCE(SUM(current_pack_qty), 0) AS total_packs
            FROM inventory
            WHERE item_id = ?
              AND COALESCE(variant_key, 0) = ?
              AND COALESCE(is_blocked, 0) = 0
              AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?))
          `)
          .get(matchedItemId, variantKey, todayIso) as { total_units: number; total_packs: number } | undefined;

        availableUnits = round2(Number(itemTotalEligibleRow?.total_units || 0));
        availablePacks = round2(Number(itemTotalEligibleRow?.total_packs || 0));

        if (!resolvedBatchNumber) {
          const fifoBatch = db
            .prepare(`
              SELECT batch_number, expiry_date FROM inventory
              WHERE item_id = ?
                AND COALESCE(variant_key, 0) = ?
                AND COALESCE(is_blocked, 0) = 0
                AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE(?))
              ORDER BY
                CASE WHEN total_stock_units > 0 THEN 0 ELSE 1 END,
                COALESCE(NULLIF(purchase_date, ''), DATE(created_at)) ASC,
                CASE WHEN expiry_date IS NULL OR expiry_date = '' THEN '9999-12-31' ELSE expiry_date END ASC,
                id ASC
              LIMIT 1
            `)
            .get(matchedItemId, variantKey, todayIso) as { batch_number?: string; expiry_date?: string } | undefined;
          resolvedBatchNumber = String(fifoBatch?.batch_number || `BATCH-${matchedVariantCode || matchedItemCode}-01`);
          if (!resolvedExpiryDate && fifoBatch?.expiry_date) {
            resolvedExpiryDate = String(fifoBatch.expiry_date);
          }
        }

        if (!allowNegativeStock && totalUnits > 0 && !isDuplicate) {
          const stockKey = `${matchedItemId}:${variantKey}`;
          const alreadyReserved = cumulativeRequestedUnitsByItemVariant.get(stockKey) || 0;
          if (alreadyReserved + totalUnits > availableUnits) {
            lineInvalidQty = true;
            hasInvalidQuantities = true;
            lineErrors.push(
              `Row #${rowNumber}: Insufficient FIFO stock for "${matchedItemName}". Available: ${availablePacks} Packs (${availableUnits} Units), Requested: ${totalUnits} Units.`
            );
          }
        }
      }

      calculatedGrossTotal = round2(calculatedGrossTotal + grossAmount);
      calculatedItemDiscountTotal = round2(calculatedItemDiscountTotal + discountAmount);
      calculatedLineTaxTotal = round2(calculatedLineTaxTotal + taxAmount);

      for (const le of lineErrors) {
        invoiceErrors.push(le);
      }

      validatedLines.push({
        rowNumber,
        rawItemCode,
        rawItemName,
        matchedItemId,
        matchedItemCode,
        matchedItemName,
        matchedVariantId,
        matchedVariantCode,
        matchedVariantName,
        matchedBy,
        packing: parsedPacking.packing,
        unitsPerPack: parsedPacking.unitsPerPack,
        batchNumber: resolvedBatchNumber,
        expiryDate: resolvedExpiryDate || '2028-12-31',
        quantity,
        looseQuantity,
        bonusQuantity,
        totalUnits,
        availablePacks,
        availableUnits,
        unitPrice,
        looseRate,
        grossAmount,
        discount1Percent,
        discount2Percent,
        discountPercent,
        discountAmount,
        taxableAmount,
        taxType,
        taxValue,
        taxPercent,
        taxAmount,
        calculatedNetAmount,
        excelNetAmount: excelNetAmount !== null ? round2(excelNetAmount) : null,
        remarks: lineRemarks,
        errors: lineErrors,
        hasMissingItem: lineMissingItem,
        hasInvalidQuantity: lineInvalidQty,
        hasInvalidValue: lineInvalidVal,
      });
    }

    // 5. Invoice-level Discount, Tax, Net Total & Payment validation
    const excelHeaderTotalDiscount = parseFiniteNumOrNull(rawInv.discount_amount);
    const excelInvoiceLevelDiscount = parseFiniteNumOrNull(rawInv.invoice_discount_amount);
    let invoiceDiscountAmount = 0;

    if (excelInvoiceLevelDiscount !== null) {
      if (excelInvoiceLevelDiscount < 0) {
        hasInvalidValues = true;
        invoiceErrors.push(`Invoice-level discount (${excelInvoiceLevelDiscount}) cannot be negative.`);
      } else {
        invoiceDiscountAmount = round2(excelInvoiceLevelDiscount);
      }
    } else if (excelHeaderTotalDiscount !== null) {
      if (excelHeaderTotalDiscount < 0) {
        hasInvalidValues = true;
        invoiceErrors.push(`Invoice discount (${excelHeaderTotalDiscount}) cannot be negative.`);
      } else if (excelHeaderTotalDiscount > calculatedItemDiscountTotal + 0.05) {
        // Summary sheet "Discount" column stores totalDiscountAmount = itemDiscountTotal + invoiceDiscountAmount
        invoiceDiscountAmount = round2(excelHeaderTotalDiscount - calculatedItemDiscountTotal);
      } else if (
        calculatedItemDiscountTotal > 0 &&
        Math.abs(excelHeaderTotalDiscount - calculatedItemDiscountTotal) > 1.0
      ) {
        hasInvalidValues = true;
        hasTotalMismatch = true;
        invoiceErrors.push(
          `Invoice Discount mismatch: Summary Discount (${round2(excelHeaderTotalDiscount)}) is less than sum of line discounts (${calculatedItemDiscountTotal}).`
        );
      }
    }

    const calculatedDiscountTotal = round2(calculatedItemDiscountTotal + invoiceDiscountAmount);
    if (calculatedDiscountTotal > calculatedGrossTotal + 0.05) {
      hasInvalidValues = true;
      invoiceErrors.push(
        `Total Discount (${calculatedDiscountTotal}) exceeds Invoice Gross Total (${calculatedGrossTotal}).`
      );
    }

    const excelAdvanceTax = parseFiniteNumOrNull(rawInv.advance_tax_amount);
    let advanceTaxAmount = 0;
    if (excelAdvanceTax !== null) {
      if (excelAdvanceTax < 0) {
        hasInvalidValues = true;
        invoiceErrors.push(`Advance Tax (${excelAdvanceTax}) cannot be negative.`);
      } else {
        advanceTaxAmount = round2(excelAdvanceTax);
      }
    }

    const calculatedTaxTotal = round2(calculatedLineTaxTotal + advanceTaxAmount);
    const excelHeaderTax = parseFiniteNumOrNull(rawInv.tax_amount);
    if (
      excelHeaderTax !== null &&
      Math.abs(excelHeaderTax - calculatedLineTaxTotal) > 1.0 &&
      Math.abs(excelHeaderTax - calculatedTaxTotal) > 1.0
    ) {
      // If none of the lines had individual tax specified, but a header tax was provided on a single-line invoice,
      // check if header tax mismatch should be flagged
      hasInvalidValues = true;
      hasTotalMismatch = true;
      invoiceErrors.push(
        `Invoice Tax mismatch: Excel header Tax is ${round2(excelHeaderTax)}, but sum of line taxes is ${calculatedLineTaxTotal}.`
      );
    }

    const calculatedNetTotal = round2(calculatedGrossTotal - calculatedDiscountTotal + calculatedTaxTotal);
    const excelNetTotal = parseFiniteNumOrNull(rawInv.net_total);

    if (excelNetTotal !== null && Math.abs(excelNetTotal - calculatedNetTotal) > 1.0) {
      hasInvalidValues = true;
      hasTotalMismatch = true;
      invoiceErrors.push(
        `Invoice Net Total mismatch: Excel Net Total is ${round2(excelNetTotal)}, but calculated Net Total (Gross ${calculatedGrossTotal} - Discount ${calculatedDiscountTotal} + Tax ${calculatedTaxTotal}) is ${calculatedNetTotal}.`
      );
    }

    const rawPaid = parseFiniteNumOrNull(rawInv.paid_amount);
    const hasExplicitPaid = rawInv.paid_amount !== undefined && rawInv.paid_amount !== null && rawInv.paid_amount !== '';
    if (hasExplicitPaid && (rawPaid === null || rawPaid < 0)) {
      hasInvalidValues = true;
      invoiceErrors.push(`Invalid Paid Amount "${rawInv.paid_amount ?? ''}". Paid Amount must be a number >= 0.`);
    }

    const prelimPaid = rawPaid !== null && rawPaid >= 0 ? round2(rawPaid) : 0;
    const modeCheck = normalizePaymentModeInput(rawInv.payment_mode, prelimPaid, calculatedNetTotal);
    if (!modeCheck.isValid) {
      hasInvalidValues = true;
      invoiceErrors.push(
        `Invalid Payment Mode "${rawInv.payment_mode}". Allowed values: Cash, Credit, Partial, Bank.`
      );
    }
    const paymentMode = modeCheck.mode;

    let paidAmount = prelimPaid;
    if (!hasExplicitPaid) {
      paidAmount = paymentMode === 'Cash' || paymentMode === 'Bank' ? calculatedNetTotal : 0;
    }

    const balanceAmount = round2(calculatedNetTotal - paidAmount);

    let status: 'valid' | 'duplicate' | 'invalid' = 'valid';
    if (isDuplicate) {
      status = 'duplicate';
    } else if (invoiceErrors.length > 0) {
      status = 'invalid';
    }

    // Reserve FIFO stock for valid invoices so subsequent invoices in the same upload are checked accurately
    if (status === 'valid' && !allowNegativeStock) {
      for (const vl of validatedLines) {
        if (vl.matchedItemId && vl.totalUnits > 0) {
          const stockKey = `${vl.matchedItemId}:${vl.matchedVariantId || 0}`;
          cumulativeRequestedUnitsByItemVariant.set(
            stockKey,
            round2((cumulativeRequestedUnitsByItemVariant.get(stockKey) || 0) + vl.totalUnits)
          );
        }
      }
    }

    previewInvoices.push({
      index: i,
      invoiceNumber: rawInvoiceNumber,
      willAutoAllocateNumber,
      rawInvoiceDate,
      normalizedInvoiceDate,
      rawCustomerCode,
      rawCustomerName,
      matchedCustomerId,
      matchedCustomerCode,
      matchedCustomerName,
      customerMatchedBy,
      invoiceType,
      paymentMode,
      salesman,
      remarks,
      lines: validatedLines,
      calculatedGrossTotal,
      calculatedItemDiscountTotal,
      invoiceDiscountAmount,
      calculatedDiscountTotal,
      calculatedTaxTotal,
      advanceTaxAmount,
      calculatedNetTotal,
      excelNetTotal: excelNetTotal !== null ? round2(excelNetTotal) : null,
      paidAmount,
      balanceAmount,
      status,
      isDuplicate,
      duplicateReason,
      hasMissingCustomer,
      hasMissingItems,
      hasInvalidQuantities,
      hasInvalidValues,
      hasTotalMismatch,
      errors: invoiceErrors,
      warnings: invoiceWarnings,
    });
  }

  const summary = {
    totalInvoices: previewInvoices.length,
    validInvoices: previewInvoices.filter((inv) => inv.status === 'valid').length,
    duplicateInvoices: previewInvoices.filter((inv) => inv.status === 'duplicate').length,
    invalidInvoices: previewInvoices.filter((inv) => inv.status === 'invalid').length,
    missingCustomersCount: previewInvoices.filter((inv) => inv.hasMissingCustomer).length,
    missingItemsCount: previewInvoices.reduce(
      (sum, inv) => sum + inv.lines.filter((l) => l.hasMissingItem).length,
      0
    ),
    invalidQuantitiesCount: previewInvoices.reduce(
      (sum, inv) => sum + inv.lines.filter((l) => l.hasInvalidQuantity).length,
      0
    ),
    invalidValuesCount: previewInvoices.filter((inv) => inv.hasInvalidValues).length,
    totalMismatchesCount: previewInvoices.filter((inv) => inv.hasTotalMismatch).length,
  };

  return { invoices: previewInvoices, summary };
}

/**
 * POST /api/sales/import-excel/preview
 * Validates parsed Excel invoices without writing to the database.
 */
salesRouter.post('/import-excel/preview', (req: Request, res: Response) => {
  try {
    const rawInvoices = Array.isArray(req.body?.invoices) ? req.body.invoices : [];
    if (rawInvoices.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No sales invoices found in the uploaded Excel file.',
      });
    }
    if (rawInvoices.length > 500) {
      return res.status(400).json({
        success: false,
        error: 'Maximum 500 invoices can be imported in a single Excel upload.',
      });
    }

    const preview = validateAndBuildSalesImportPreview(rawInvoices);
    res.json({
      success: true,
      ...preview,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logSystemError({
      module: 'sales',
      operation: 'POST /api/sales/import-excel/preview',
      userMessage: msg,
      username: req.user?.username,
    });
    res.status(400).json({ success: false, error: msg });
  }
});

/**
 * POST /api/sales/import-excel/commit
 * Re-validates all submitted invoices, skips duplicate invoice numbers,
 * rejects invalid invoices, and imports each valid invoice inside its own
 * atomic database transaction via processSaleUpsert (updating stock, batches,
 * customer ledger, cash/bank accounts, and journal entries).
 */
salesRouter.post('/import-excel/commit', (req: Request, res: Response) => {
  try {
    const rawInvoices = Array.isArray(req.body?.invoices) ? req.body.invoices : [];
    if (rawInvoices.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No sales invoices provided for import.',
      });
    }
    if (rawInvoices.length > 500) {
      return res.status(400).json({
        success: false,
        error: 'Maximum 500 invoices can be imported in a single batch.',
      });
    }

    triggerPreChangeBackupIfEnabled('import_sales_invoices_excel');

    const { invoices: validatedInvoices } = validateAndBuildSalesImportPreview(rawInvoices);
    const db = getDatabase();
    const actorName = req.user?.full_name || req.user?.username || 'Super Admin';
    const actorId = req.user?.id || null;

    const importedInvoices: Array<{
      id: number;
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      customerCode: string;
      itemsCount: number;
      netTotal: number;
      paidAmount: number;
      paymentMode: string;
    }> = [];

    const skippedDuplicates: Array<{
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      reason: string;
    }> = [];

    const failedInvoices: Array<{
      invoiceNumber: string;
      invoiceDate: string;
      customerName: string;
      errors: string[];
    }> = [];

    for (const inv of validatedInvoices) {
      const displayInvNo = inv.invoiceNumber || `(Auto #${inv.index + 1})`;
      const displayCustomer =
        inv.matchedCustomerName || inv.rawCustomerName || inv.rawCustomerCode || 'Walk-in Cash Customer';

      if (inv.status === 'duplicate') {
        skippedDuplicates.push({
          invoiceNumber: displayInvNo,
          invoiceDate: inv.normalizedInvoiceDate,
          customerName: displayCustomer,
          reason: inv.duplicateReason || `Duplicate Invoice Number "${displayInvNo}".`,
        });
        continue;
      }

      if (inv.status === 'invalid') {
        failedInvoices.push({
          invoiceNumber: displayInvNo,
          invoiceDate: inv.normalizedInvoiceDate,
          customerName: displayCustomer,
          errors: inv.errors.length > 0 ? inv.errors : ['Validation failed.'],
        });
        continue;
      }

      // Build the payload for processSaleUpsert (which executes inside a single SQLite transaction)
      try {
        const upsertBody: Record<string, unknown> = {
          is_excel_import: true,
          preserve_imported_invoice_number: Boolean(inv.invoiceNumber),
          invoice_number: inv.invoiceNumber || undefined,
          invoice_date: inv.normalizedInvoiceDate,
          customer_account_id: inv.matchedCustomerId,
          customer_name: inv.matchedCustomerName,
          invoice_type: inv.invoiceType,
          payment_mode: inv.paymentMode,
          salesman: inv.salesman,
          invoice_discount_amount: inv.invoiceDiscountAmount,
          advance_tax_applicable: inv.advanceTaxAmount > 0 ? 1 : 0,
          exact_advance_tax_amount: inv.advanceTaxAmount,
          paid_amount: inv.paidAmount,
          status: 'completed',
          remarks: inv.remarks
            ? inv.remarks
            : `Imported from Excel${inv.invoiceNumber ? ` (${inv.invoiceNumber})` : ''}`,
          items: inv.lines.map((line) => ({
            item_id: line.matchedItemId,
            variant_id: line.matchedVariantId,
            packing: line.packing,
            batch_number: line.batchNumber,
            expiry_date: line.expiryDate,
            quantity: line.quantity,
            loose_quantity: line.looseQuantity,
            bonus_quantity: line.bonusQuantity,
            unit_price: line.unitPrice,
            loose_rate: line.looseRate,
            discount_1_percent: line.discount1Percent,
            discount_2_percent: line.discount2Percent,
            discount_percent: line.discountPercent,
            exact_discount_amount: line.discountAmount,
            tax_type: line.taxType,
            tax_value: line.taxValue,
            tax_percent: line.taxPercent,
            exact_tax_amount: line.taxAmount,
            remarks: line.remarks,
          })),
        };

        const newSaleId = processSaleUpsert(null, upsertBody);

        db.prepare('UPDATE sales SET created_by = ?, updated_by = ? WHERE id = ?').run(
          actorName,
          actorName,
          newSaleId
        );

        const createdSale = db
          .prepare('SELECT id, invoice_number, net_total, paid_amount FROM sales WHERE id = ?')
          .get(newSaleId) as
          | { id: number; invoice_number: string; net_total: number; paid_amount: number }
          | undefined;

        importedInvoices.push({
          id: newSaleId,
          invoiceNumber: createdSale?.invoice_number || inv.invoiceNumber || displayInvNo,
          invoiceDate: inv.normalizedInvoiceDate,
          customerName: inv.matchedCustomerName,
          customerCode: inv.matchedCustomerCode,
          itemsCount: inv.lines.length,
          netTotal: Number(createdSale?.net_total ?? inv.calculatedNetTotal),
          paidAmount: Number(createdSale?.paid_amount ?? inv.paidAmount),
          paymentMode: inv.paymentMode,
        });
      } catch (txErr: unknown) {
        const errMsg = txErr instanceof Error ? txErr.message : String(txErr);
        // Check if failure was due to a concurrent duplicate invoice number insert
        if (/duplicate invoice number|UNIQUE constraint failed: sales\.invoice_number/i.test(errMsg)) {
          skippedDuplicates.push({
            invoiceNumber: displayInvNo,
            invoiceDate: inv.normalizedInvoiceDate,
            customerName: displayCustomer,
            reason: errMsg,
          });
        } else {
          failedInvoices.push({
            invoiceNumber: displayInvNo,
            invoiceDate: inv.normalizedInvoiceDate,
            customerName: displayCustomer,
            errors: [errMsg],
          });
        }
      }
    }

    if (importedInvoices.length > 0) {
      try {
        db.prepare(`
          INSERT INTO auth_audit_logs (user_id, username, action, status, ip_address, details)
          VALUES (?, ?, 'EXCEL_IMPORT_SALES', 'SUCCESS', ?, ?)
        `).run(
          actorId,
          actorName,
          req.ip || '',
          `Imported ${importedInvoices.length} Sales Invoice(s) from Excel (${skippedDuplicates.length} duplicate(s) skipped, ${failedInvoices.length} failed)`
        );
      } catch {
        // Ignore non-fatal audit log errors
      }
    }

    res.json({
      success: true,
      summary: {
        totalSubmitted: validatedInvoices.length,
        successfulCount: importedInvoices.length,
        skippedDuplicatesCount: skippedDuplicates.length,
        failedCount: failedInvoices.length,
      },
      importedInvoices,
      skippedDuplicates,
      failedInvoices,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logSystemError({
      module: 'sales',
      operation: 'POST /api/sales/import-excel/commit',
      userMessage: msg,
      username: req.user?.username,
    });
    res.status(400).json({ success: false, error: msg });
  }
});

