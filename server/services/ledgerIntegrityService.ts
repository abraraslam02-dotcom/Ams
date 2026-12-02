import { getDatabase } from '../db/connection.ts';
import { recalculateAccountBalance, POSTED_INVOICE_JE_FILTER_SQL } from '../routes/accounts.ts';

export type CanonicalInvoiceStatus = 'draft' | 'held' | 'completed' | 'cancelled';

const HELD_OR_DRAFT_STATUSES = new Set([
  'held',
  'hold',
  'on_hold',
  'on hold',
  'draft',
  'temp',
  'temporary',
  'pending_hold',
]);

const COMPLETED_STATUSES = new Set(['completed', 'posted', 'confirmed', 'final']);

export function isHeldOrDraftStatus(statusVal: unknown): boolean {
  const normalized = String(statusVal ?? '').trim().toLowerCase();
  return HELD_OR_DRAFT_STATUSES.has(normalized);
}

export function isPostedCompletedStatus(statusVal: unknown): boolean {
  const normalized = String(statusVal ?? '').trim().toLowerCase();
  return COMPLETED_STATUSES.has(normalized);
}

export function normalizeInvoiceStatus(
  rawStatus: unknown,
  defaultStatus: 'completed' | 'held' | 'draft' = 'completed'
): CanonicalInvoiceStatus {
  const normalized = String(rawStatus ?? '').trim().toLowerCase();
  if (!normalized) return defaultStatus;
  if (normalized === 'cancelled' || normalized === 'canceled') return 'cancelled';
  if (normalized === 'draft') return 'draft';
  if (HELD_OR_DRAFT_STATUSES.has(normalized)) return 'held';
  if (COMPLETED_STATUSES.has(normalized)) return 'completed';
  return defaultStatus;
}

/**
 * Removes all journal entries linked to a Sale ID (used when a held/draft sale is saved/discarded,
 * or before re-posting an edited sale) and recalculates any affected accounts.
 */
export function cleanupSaleJournalEntries(saleId: number): number {
  const db = getDatabase();
  const existingSale = db
    .prepare(
      'SELECT id, customer_account_id, payment_account_id, journal_entry_id, payment_journal_entry_id FROM sales WHERE id = ?'
    )
    .get(saleId) as
    | {
        id: number;
        customer_account_id: number | null;
        payment_account_id: number | null;
        journal_entry_id: number | null;
        payment_journal_entry_id: number | null;
      }
    | undefined;

  const linkedRows = db
    .prepare(
      "SELECT id FROM journal_entries WHERE reference_type IN ('SALE', 'SALES') AND reference_id = ?"
    )
    .all(saleId) as Array<{ id: number }>;

  const journalIdSet = new Set<number>(linkedRows.map((r) => Number(r.id)));
  if (existingSale?.journal_entry_id) journalIdSet.add(Number(existingSale.journal_entry_id));
  if (existingSale?.payment_journal_entry_id) {
    journalIdSet.add(Number(existingSale.payment_journal_entry_id));
  }
  journalIdSet.delete(0);

  const affectedAccounts = new Set<number>();
  if (existingSale?.customer_account_id) {
    affectedAccounts.add(Number(existingSale.customer_account_id));
  }
  if (existingSale?.payment_account_id) {
    affectedAccounts.add(Number(existingSale.payment_account_id));
  }

  for (const jId of journalIdSet) {
    const lines = db
      .prepare('SELECT account_id FROM journal_entry_lines WHERE journal_entry_id = ?')
      .all(jId) as Array<{ account_id: number }>;
    for (const l of lines) {
      if (l.account_id) affectedAccounts.add(Number(l.account_id));
    }
    db.prepare('DELETE FROM journal_entry_lines WHERE journal_entry_id = ?').run(jId);
    db.prepare('DELETE FROM journal_entries WHERE id = ?').run(jId);
  }

  if (existingSale) {
    db.prepare(
      'UPDATE sales SET journal_entry_id = NULL, payment_journal_entry_id = NULL WHERE id = ?'
    ).run(saleId);
  }

  for (const accId of affectedAccounts) {
    recalculateAccountBalance(accId);
  }

  return journalIdSet.size;
}

/**
 * Removes PURCHASE journal entries (and any prior edit-reversal adjustment JEs) linked to a Purchase ID
 * when holding, editing, or discarding a purchase invoice, then recalculates all touched accounts.
 */
export function cleanupPurchaseJournalEntries(
  purchaseId: number,
  options?: { includeEditReversalAdjustments?: boolean }
): number {
  const db = getDatabase();
  const includeEditAdj = options?.includeEditReversalAdjustments !== false;

  const existingPurchase = db
    .prepare(
      'SELECT id, supplier_account_id, payment_account_id, journal_entry_id FROM purchases WHERE id = ?'
    )
    .get(purchaseId) as
    | {
        id: number;
        supplier_account_id: number | null;
        payment_account_id: number | null;
        journal_entry_id: number | null;
      }
    | undefined;

  const purchaseJeRows = db
    .prepare("SELECT id FROM journal_entries WHERE reference_type = 'PURCHASE' AND reference_id = ?")
    .all(purchaseId) as Array<{ id: number }>;

  const journalIdSet = new Set<number>(purchaseJeRows.map((r) => Number(r.id)));
  if (existingPurchase?.journal_entry_id) {
    const refTypeRow = db
      .prepare('SELECT id, reference_type FROM journal_entries WHERE id = ?')
      .get(existingPurchase.journal_entry_id) as { id: number; reference_type: string } | undefined;
    if (refTypeRow && refTypeRow.reference_type === 'PURCHASE') {
      journalIdSet.add(Number(refTypeRow.id));
    }
  }

  if (includeEditAdj) {
    const editRevRows = db
      .prepare(
        `SELECT id FROM journal_entries
         WHERE reference_type = 'ADJUSTMENT'
           AND reference_id = ?
           AND (
             description LIKE '%Invoice Edit & Re-posting%'
             OR description LIKE '%Offline Sync Edit & Re-posting%'
           )`
      )
      .all(purchaseId) as Array<{ id: number }>;
    for (const er of editRevRows) {
      journalIdSet.add(Number(er.id));
    }
  }

  journalIdSet.delete(0);

  const affectedAccounts = new Set<number>();
  if (existingPurchase?.supplier_account_id) {
    affectedAccounts.add(Number(existingPurchase.supplier_account_id));
  }
  if (existingPurchase?.payment_account_id) {
    affectedAccounts.add(Number(existingPurchase.payment_account_id));
  }

  for (const jId of journalIdSet) {
    const lines = db
      .prepare('SELECT account_id FROM journal_entry_lines WHERE journal_entry_id = ?')
      .all(jId) as Array<{ account_id: number }>;
    for (const l of lines) {
      if (l.account_id) affectedAccounts.add(Number(l.account_id));
    }
    db.prepare('DELETE FROM journal_entry_lines WHERE journal_entry_id = ?').run(jId);
    db.prepare('DELETE FROM journal_entries WHERE id = ?').run(jId);
  }

  if (existingPurchase) {
    db.prepare('UPDATE purchases SET journal_entry_id = NULL WHERE id = ?').run(purchaseId);
  }

  for (const accId of affectedAccounts) {
    recalculateAccountBalance(accId);
  }

  return journalIdSet.size;
}

export interface LedgerIntegrityAuditReport {
  removedNonPostedSaleJEs: number;
  removedNonPostedPurchaseJEs: number;
  removedDuplicateSaleJEs: number;
  removedDuplicatePurchaseJEs: number;
  recalculatedAccounts: number;
}

/**
 * Audits and repairs any journal entries incorrectly created for held/draft/cancelled/orphaned
 * sales or purchases, removes redundant invoice-edit duplicate JEs while strictly preserving
 * all genuine posted invoices and manual ledger vouchers, and recalculates affected account balances.
 */
export function reconcileHeldAndDuplicateLedgerEntries(): LedgerIntegrityAuditReport {
  const db = getDatabase();
  const report: LedgerIntegrityAuditReport = {
    removedNonPostedSaleJEs: 0,
    removedNonPostedPurchaseJEs: 0,
    removedDuplicateSaleJEs: 0,
    removedDuplicatePurchaseJEs: 0,
    recalculatedAccounts: 0,
  };

  const tx = db.transaction(() => {
    const affectedAccounts = new Set<number>();

    const deleteJeIds = (ids: number[]): number => {
      let count = 0;
      for (const jeId of ids) {
        if (!jeId) continue;
        const lines = db
          .prepare('SELECT account_id FROM journal_entry_lines WHERE journal_entry_id = ?')
          .all(jeId) as Array<{ account_id: number }>;
        for (const l of lines) {
          if (l.account_id) affectedAccounts.add(Number(l.account_id));
        }
        db.prepare('DELETE FROM journal_entry_lines WHERE journal_entry_id = ?').run(jeId);
        const del = db.prepare('DELETE FROM journal_entries WHERE id = ?').run(jeId);
        count += Number(del.changes || 0);
      }
      return count;
    };

    // 1. Remove any SALE journal entries whose sale row does not exist OR is not 'completed'
    const invalidSaleJEs = db
      .prepare(`
        SELECT je.id, s.customer_account_id
        FROM journal_entries je
        LEFT JOIN sales s ON s.id = je.reference_id
        WHERE je.reference_type IN ('SALE', 'SALES')
          AND (s.id IS NULL OR LOWER(TRIM(COALESCE(s.status, ''))) != 'completed')
      `)
      .all() as Array<{ id: number; customer_account_id: number | null }>;

    for (const r of invalidSaleJEs) {
      if (r.customer_account_id) affectedAccounts.add(Number(r.customer_account_id));
    }
    report.removedNonPostedSaleJEs = deleteJeIds(invalidSaleJEs.map((r) => Number(r.id)));

    // Ensure non-completed sales never retain dangling journal_entry_id pointers
    const nonCompletedSalesWithPtrs = db
      .prepare(`
        SELECT id, customer_account_id, journal_entry_id, payment_journal_entry_id
        FROM sales
        WHERE LOWER(TRIM(COALESCE(status, ''))) != 'completed'
          AND (journal_entry_id IS NOT NULL OR payment_journal_entry_id IS NOT NULL)
      `)
      .all() as Array<{
        id: number;
        customer_account_id: number | null;
        journal_entry_id: number | null;
        payment_journal_entry_id: number | null;
      }>;
    for (const s of nonCompletedSalesWithPtrs) {
      if (s.customer_account_id) affectedAccounts.add(Number(s.customer_account_id));
      const extraIds = [Number(s.journal_entry_id || 0), Number(s.payment_journal_entry_id || 0)].filter(Boolean);
      report.removedNonPostedSaleJEs += deleteJeIds(extraIds);
      db.prepare('UPDATE sales SET journal_entry_id = NULL, payment_journal_entry_id = NULL WHERE id = ?').run(s.id);
    }

    // 2. Remove any PURCHASE journal entries whose purchase row does not exist OR is not 'completed'
    const invalidPurchaseJEs = db
      .prepare(`
        SELECT je.id, p.supplier_account_id
        FROM journal_entries je
        LEFT JOIN purchases p ON p.id = je.reference_id
        WHERE je.reference_type = 'PURCHASE'
          AND (p.id IS NULL OR LOWER(TRIM(COALESCE(p.status, ''))) != 'completed')
      `)
      .all() as Array<{ id: number; supplier_account_id: number | null }>;

    for (const r of invalidPurchaseJEs) {
      if (r.supplier_account_id) affectedAccounts.add(Number(r.supplier_account_id));
    }
    report.removedNonPostedPurchaseJEs = deleteJeIds(invalidPurchaseJEs.map((r) => Number(r.id)));

    const nonCompletedPurchasesWithPtrs = db
      .prepare(`
        SELECT id, supplier_account_id, journal_entry_id
        FROM purchases
        WHERE LOWER(TRIM(COALESCE(status, ''))) != 'completed'
          AND journal_entry_id IS NOT NULL
      `)
      .all() as Array<{ id: number; supplier_account_id: number | null; journal_entry_id: number | null }>;
    for (const p of nonCompletedPurchasesWithPtrs) {
      if (p.supplier_account_id) affectedAccounts.add(Number(p.supplier_account_id));
      if (p.journal_entry_id) {
        report.removedNonPostedPurchaseJEs += deleteJeIds([Number(p.journal_entry_id)]);
      }
      db.prepare('UPDATE purchases SET journal_entry_id = NULL WHERE id = ?').run(p.id);
    }

    // 3. Remove duplicate non-receipt SALE journal entries (more than 1 JE-SAL per sale_id)
    const dupSaleHeaderGroups = db
      .prepare(`
        SELECT reference_id
        FROM journal_entries
        WHERE reference_type IN ('SALE', 'SALES') AND status = 'posted' AND entry_number NOT LIKE 'JE-SRC-%'
        GROUP BY reference_id
        HAVING COUNT(*) > 1
      `)
      .all() as Array<{ reference_id: number }>;

    for (const grp of dupSaleHeaderGroups) {
      const saleRow = db
        .prepare('SELECT id, journal_entry_id FROM sales WHERE id = ?')
        .get(grp.reference_id) as { id: number; journal_entry_id: number | null } | undefined;
      const allJes = db
        .prepare(`
          SELECT id FROM journal_entries
          WHERE reference_type IN ('SALE', 'SALES') AND reference_id = ? AND status = 'posted' AND entry_number NOT LIKE 'JE-SRC-%'
          ORDER BY id DESC
        `)
        .all(grp.reference_id) as Array<{ id: number }>;
      const keepId =
        saleRow?.journal_entry_id && allJes.some((j) => Number(j.id) === Number(saleRow.journal_entry_id))
          ? Number(saleRow.journal_entry_id)
          : Number(allJes[0]?.id || 0);
      const toRemove = allJes.map((j) => Number(j.id)).filter((id) => id !== keepId);
      report.removedDuplicateSaleJEs += deleteJeIds(toRemove);
      if (saleRow && keepId && Number(saleRow.journal_entry_id || 0) !== keepId) {
        db.prepare('UPDATE sales SET journal_entry_id = ? WHERE id = ?').run(keepId, saleRow.id);
      }
    }

    // Also dedupe duplicate payment receipt JEs (JE-SRC-*) per sale_id if any
    const dupSalePayGroups = db
      .prepare(`
        SELECT reference_id
        FROM journal_entries
        WHERE reference_type IN ('SALE', 'SALES') AND status = 'posted' AND entry_number LIKE 'JE-SRC-%'
        GROUP BY reference_id
        HAVING COUNT(*) > 1
      `)
      .all() as Array<{ reference_id: number }>;

    for (const grp of dupSalePayGroups) {
      const saleRow = db
        .prepare('SELECT id, payment_journal_entry_id FROM sales WHERE id = ?')
        .get(grp.reference_id) as { id: number; payment_journal_entry_id: number | null } | undefined;
      const allJes = db
        .prepare(`
          SELECT id FROM journal_entries
          WHERE reference_type IN ('SALE', 'SALES') AND reference_id = ? AND status = 'posted' AND entry_number LIKE 'JE-SRC-%'
          ORDER BY id DESC
        `)
        .all(grp.reference_id) as Array<{ id: number }>;
      const keepId =
        saleRow?.payment_journal_entry_id &&
        allJes.some((j) => Number(j.id) === Number(saleRow.payment_journal_entry_id))
          ? Number(saleRow.payment_journal_entry_id)
          : Number(allJes[0]?.id || 0);
      const toRemove = allJes.map((j) => Number(j.id)).filter((id) => id !== keepId);
      report.removedDuplicateSaleJEs += deleteJeIds(toRemove);
      if (saleRow && keepId && Number(saleRow.payment_journal_entry_id || 0) !== keepId) {
        db.prepare('UPDATE sales SET payment_journal_entry_id = ? WHERE id = ?').run(keepId, saleRow.id);
      }
    }

    // 4. Clean up redundant duplicate PURCHASE JEs (created by older edit reversal+repost cycles)
    const dupPurchaseGroups = db
      .prepare(`
        SELECT reference_id
        FROM journal_entries
        WHERE reference_type = 'PURCHASE' AND status = 'posted'
        GROUP BY reference_id
        HAVING COUNT(*) > 1
      `)
      .all() as Array<{ reference_id: number }>;

    for (const grp of dupPurchaseGroups) {
      const purRow = db
        .prepare('SELECT id, journal_entry_id, supplier_account_id FROM purchases WHERE id = ?')
        .get(grp.reference_id) as
        | { id: number; journal_entry_id: number | null; supplier_account_id: number | null }
        | undefined;
      const allPurchaseJes = db
        .prepare(`
          SELECT id FROM journal_entries
          WHERE reference_type = 'PURCHASE' AND reference_id = ? AND status = 'posted'
          ORDER BY id DESC
        `)
        .all(grp.reference_id) as Array<{ id: number }>;
      const keepId =
        purRow?.journal_entry_id && allPurchaseJes.some((j) => Number(j.id) === Number(purRow.journal_entry_id))
          ? Number(purRow.journal_entry_id)
          : Number(allPurchaseJes[0]?.id || 0);

      // Remove superseded PURCHASE JEs only along with their edit-reversal ADJUSTMENT JEs so net accounting stays exact
      const editRevAdjs = db
        .prepare(`
          SELECT id FROM journal_entries
          WHERE reference_type = 'ADJUSTMENT'
            AND reference_id = ?
            AND (
              description LIKE '%Invoice Edit & Re-posting%'
              OR description LIKE '%Offline Sync Edit & Re-posting%'
            )
        `)
        .all(grp.reference_id) as Array<{ id: number }>;

      const supersededPurchaseJes = allPurchaseJes.map((j) => Number(j.id)).filter((id) => id !== keepId);
      if (supersededPurchaseJes.length > 0 && editRevAdjs.length > 0) {
        report.removedDuplicatePurchaseJEs += deleteJeIds([
          ...supersededPurchaseJes,
          ...editRevAdjs.map((a) => Number(a.id)),
        ]);
      } else if (supersededPurchaseJes.length > 0) {
        report.removedDuplicatePurchaseJEs += deleteJeIds(supersededPurchaseJes);
      }

      if (purRow && keepId && Number(purRow.journal_entry_id || 0) !== keepId) {
        db.prepare('UPDATE purchases SET journal_entry_id = ? WHERE id = ?').run(keepId, purRow.id);
      }
      if (purRow?.supplier_account_id) {
        affectedAccounts.add(Number(purRow.supplier_account_id));
      }
    }

    // 5. Also verify all accounts for any balance drift vs posted journal entries
    const allAccounts = db
      .prepare(`
        SELECT a.id, a.opening_balance, a.opening_balance_type, a.current_balance, a.current_balance_type,
               a.total_debit, a.total_credit,
               COALESCE(SUM(CASE WHEN je.status = 'posted' AND je.reference_type != 'OPENING_BALANCE' AND ${POSTED_INVOICE_JE_FILTER_SQL} THEN jl.debit_amount ELSE 0 END), 0) as tx_dr,
               COALESCE(SUM(CASE WHEN je.status = 'posted' AND je.reference_type != 'OPENING_BALANCE' AND ${POSTED_INVOICE_JE_FILTER_SQL} THEN jl.credit_amount ELSE 0 END), 0) as tx_cr
        FROM accounts a
        LEFT JOIN journal_entry_lines jl ON jl.account_id = a.id
        LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
        GROUP BY a.id
      `)
      .all() as Array<Record<string, any>>;

    for (const acc of allAccounts) {
      const id = Number(acc.id);
      if (affectedAccounts.has(id)) continue;
      const openBal = Math.round((Number(acc.opening_balance) || 0) * 100) / 100;
      const openType = acc.opening_balance_type === 'Credit' ? 'Credit' : 'Debit';
      const expDr = Math.round(((openType === 'Debit' ? openBal : 0) + Number(acc.tx_dr || 0)) * 100) / 100;
      const expCr = Math.round(((openType === 'Credit' ? openBal : 0) + Number(acc.tx_cr || 0)) * 100) / 100;
      const net = Math.round((expDr - expCr) * 100) / 100;
      const expBal = Math.abs(net);
      const expType = net > 0 ? 'Debit' : net < 0 ? 'Credit' : openType;
      if (
        Math.abs(expBal - Number(acc.current_balance || 0)) > 0.01 ||
        expType !== acc.current_balance_type ||
        Math.abs(expDr - Number(acc.total_debit || 0)) > 0.01 ||
        Math.abs(expCr - Number(acc.total_credit || 0)) > 0.01
      ) {
        affectedAccounts.add(id);
      }
    }

    for (const accId of affectedAccounts) {
      recalculateAccountBalance(accId);
      report.recalculatedAccounts++;
    }
  });

  tx();
  return report;
}

export interface LedgerDuplicateLineItem {
  journalLineId: number;
  journalEntryId: number;
  entryNumber: string;
  entryDate: string;
  referenceType: string;
  referenceId: number | null;
  documentNumber: string;
  accountId: number;
  accountCode: string;
  accountName: string;
  accountGroup: string;
  ledgerType: string;
  debitAmount: number;
  creditAmount: number;
  description: string;
  isPrimaryLinked: boolean;
  safeToRemoveJe: boolean;
  sameJournalEntryAsKeep: boolean;
}

export interface LedgerDuplicateGroup {
  groupKey: string;
  matchType: 'SAME_DOC_SAME_SIDE' | 'IDENTICAL_POSTING' | 'DUPLICATE_DOCUMENT_HEADER';
  severity: 'exact' | 'review';
  documentNumber: string;
  accountId: number;
  accountCode: string;
  accountName: string;
  accountGroup: string;
  side: 'Debit' | 'Credit' | 'Header';
  duplicateCount: number;
  excessAmount: number;
  reason: string;
  keepEntry: LedgerDuplicateLineItem;
  duplicateEntries: LedgerDuplicateLineItem[];
}

export interface LedgerDuplicateScanResult {
  source: 'local_sqlite' | 'firebase_cloud';
  scannedLinesCount: number;
  scannedAccountsCount: number;
  totalGroupsFound: number;
  totalDuplicateRowsFound: number;
  totalExcessDebit: number;
  totalExcessCredit: number;
  safeAutoCleanCount: number;
  groups: LedgerDuplicateGroup[];
  checkedAt: string;
}

const DOC_TOKEN_REGEX =
  /\b((?:DRF-SI|HLD-SI|SI|PI|SR|PR|CB|PV|JV|CV|CRV|CPV|BRV|BPV|ADJ|INV|BILL)-[A-Z0-9-]+)\b/i;

function round2Ledger(val: unknown): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function extractDocumentTokenFromText(text: unknown): string {
  const s = String(text || '').trim();
  if (!s) return '';
  const m = s.match(DOC_TOKEN_REGEX);
  return m ? m[1].toUpperCase() : '';
}

interface RawAnalyzableLedgerRow {
  journalLineId: number;
  journalEntryId: number;
  entryNumber: string;
  entryDate: string;
  referenceType: string;
  referenceId: number | null;
  documentNumber: string;
  extractedDocToken: string;
  accountId: number;
  accountCode: string;
  accountName: string;
  accountGroup: string;
  ledgerType: string;
  debitAmount: number;
  creditAmount: number;
  description: string;
  isPrimaryLinked: boolean;
}

function analyzeNormalizedLedgerRows(
  rows: RawAnalyzableLedgerRow[],
  headerDuplicates: LedgerDuplicateGroup[],
  options?: {
    searchQuery?: string;
    accountId?: number;
    startDate?: string;
    endDate?: string;
  },
  source: 'local_sqlite' | 'firebase_cloud' = 'local_sqlite'
): LedgerDuplicateScanResult {
  const startFilter = String(options?.startDate || '').trim();
  const endFilter = String(options?.endDate || '').trim();
  const accountIdFilter = options?.accountId && Number(options.accountId) > 0 ? Number(options.accountId) : null;
  const searchTokens = String(options?.searchQuery || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const scopedRows = rows.filter((r) => {
    if (accountIdFilter && Number(r.accountId) !== accountIdFilter) return false;
    if (startFilter && r.entryDate && r.entryDate < startFilter) return false;
    if (endFilter && r.entryDate && r.entryDate > endFilter) return false;
    return true;
  });

  const groups: LedgerDuplicateGroup[] = [];
  const groupedLineIds = new Set<number>();

  // Pass 1: Same Account + Same Document Token/Number + Same Debit/Credit Side
  const docBuckets = new Map<string, RawAnalyzableLedgerRow[]>();
  for (const row of scopedRows) {
    const docKey = String(row.documentNumber || row.extractedDocToken || '').trim().toUpperCase();
    if (!docKey) continue;
    // Ignore auto-generated JE entry numbers when grouping by document number unless no source doc exists
    if (/^JE-[A-Z0-9-]+$/i.test(docKey) && !row.extractedDocToken) continue;

    const effectiveDoc = row.extractedDocToken && /^JE-/i.test(row.documentNumber) ? row.extractedDocToken : docKey;
    const isDr = row.debitAmount > 0.005;
    const isCr = row.creditAmount > 0.005;
    if (!isDr && !isCr) continue;

    const side = isDr ? 'Debit' : 'Credit';
    const key = `DOC::${row.accountId}::${effectiveDoc}::${side}`;
    const bucket = docBuckets.get(key) || [];
    bucket.push({ ...row, documentNumber: effectiveDoc });
    docBuckets.set(key, bucket);
  }

  for (const [key, bucket] of docBuckets.entries()) {
    if (bucket.length <= 1) continue;

    // Sort so authoritative/primary-linked entry comes first, then earliest journalEntryId & journalLineId
    const sorted = [...bucket].sort((a, b) => {
      if (a.isPrimaryLinked !== b.isPrimaryLinked) return a.isPrimaryLinked ? -1 : 1;
      if (a.journalEntryId !== b.journalEntryId) return a.journalEntryId - b.journalEntryId;
      return a.journalLineId - b.journalLineId;
    });

    const keepRaw = sorted[0];
    const side: 'Debit' | 'Credit' = keepRaw.debitAmount > 0.005 ? 'Debit' : 'Credit';
    const keepAmt = side === 'Debit' ? keepRaw.debitAmount : keepRaw.creditAmount;

    // Check if distinct voucher numbers exist on different dates/amounts (e.g. partial payments CRV-001 + CRV-002 against SI-001)
    const distinctSourceVouchers = new Set(
      sorted.map((r) => `${r.referenceType}:${r.referenceId || r.entryNumber}`)
    );
    const sameAmtAndDate = sorted.every(
      (r) =>
        Math.abs((side === 'Debit' ? r.debitAmount : r.creditAmount) - keepAmt) < 0.01 &&
        r.entryDate === keepRaw.entryDate
    );
    const isSameReferenceInvoice = sorted.every((r) => r.referenceType === keepRaw.referenceType);
    const isExact = isSameReferenceInvoice || sameAmtAndDate || distinctSourceVouchers.size < sorted.length;

    const keepItem: LedgerDuplicateLineItem = {
      ...keepRaw,
      safeToRemoveJe: false,
      sameJournalEntryAsKeep: false,
    };

    const dupItems: LedgerDuplicateLineItem[] = sorted.slice(1).map((d) => {
      const sameJe = d.journalEntryId === keepRaw.journalEntryId;
      return {
        ...d,
        sameJournalEntryAsKeep: sameJe,
        safeToRemoveJe: !sameJe && isExact && !d.isPrimaryLinked,
      };
    });

    const excessAmount = round2Ledger(
      dupItems.reduce((s, d) => s + (side === 'Debit' ? d.debitAmount : d.creditAmount), 0)
    );

    for (const item of sorted) {
      groupedLineIds.add(item.journalLineId);
    }

    groups.push({
      groupKey: key,
      matchType: 'SAME_DOC_SAME_SIDE',
      severity: isExact ? 'exact' : 'review',
      documentNumber: keepRaw.documentNumber,
      accountId: keepRaw.accountId,
      accountCode: keepRaw.accountCode,
      accountName: keepRaw.accountName,
      accountGroup: keepRaw.accountGroup,
      side,
      duplicateCount: sorted.length,
      excessAmount,
      reason: isExact
        ? `${sorted.length} ${side} entries found for "${keepRaw.documentNumber}" on ${keepRaw.accountName}`
        : `${sorted.length} ${side} postings reference "${keepRaw.documentNumber}" on ${keepRaw.accountName} (verify if partial payment or duplicate)`,
      keepEntry: keepItem,
      duplicateEntries: dupItems,
    });
  }

  // Pass 2: Identical Same-Day, Same-Account, Same-Amount, Same-Description/Narration lines not already grouped
  const exactBuckets = new Map<string, RawAnalyzableLedgerRow[]>();
  for (const row of scopedRows) {
    if (groupedLineIds.has(row.journalLineId)) continue;
    const amt = round2Ledger(row.debitAmount > 0.005 ? row.debitAmount : row.creditAmount);
    if (amt <= 0) continue;
    const side = row.debitAmount > 0.005 ? 'Debit' : 'Credit';
    const normDesc = String(row.description || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!normDesc) continue;
    const key = `EXACT::${row.accountId}::${row.entryDate}::${side}::${amt.toFixed(2)}::${normDesc}`;
    const bucket = exactBuckets.get(key) || [];
    bucket.push(row);
    exactBuckets.set(key, bucket);
  }

  for (const [key, bucket] of exactBuckets.entries()) {
    if (bucket.length <= 1) continue;
    const sorted = [...bucket].sort((a, b) => {
      if (a.isPrimaryLinked !== b.isPrimaryLinked) return a.isPrimaryLinked ? -1 : 1;
      if (a.journalEntryId !== b.journalEntryId) return a.journalEntryId - b.journalEntryId;
      return a.journalLineId - b.journalLineId;
    });

    const keepRaw = sorted[0];
    const side: 'Debit' | 'Credit' = keepRaw.debitAmount > 0.005 ? 'Debit' : 'Credit';
    const keepItem: LedgerDuplicateLineItem = {
      ...keepRaw,
      safeToRemoveJe: false,
      sameJournalEntryAsKeep: false,
    };
    const dupItems: LedgerDuplicateLineItem[] = sorted.slice(1).map((d) => {
      const sameJe = d.journalEntryId === keepRaw.journalEntryId;
      return {
        ...d,
        sameJournalEntryAsKeep: sameJe,
        safeToRemoveJe: !sameJe && !d.isPrimaryLinked,
      };
    });
    const excessAmount = round2Ledger(
      dupItems.reduce((s, d) => s + (side === 'Debit' ? d.debitAmount : d.creditAmount), 0)
    );

    groups.push({
      groupKey: key,
      matchType: 'IDENTICAL_POSTING',
      severity: 'exact',
      documentNumber: keepRaw.documentNumber || keepRaw.entryNumber,
      accountId: keepRaw.accountId,
      accountCode: keepRaw.accountCode,
      accountName: keepRaw.accountName,
      accountGroup: keepRaw.accountGroup,
      side,
      duplicateCount: sorted.length,
      excessAmount,
      reason: `${sorted.length} identical ${side} postings on ${keepRaw.entryDate} for Rs. ${(side === 'Debit' ? keepRaw.debitAmount : keepRaw.creditAmount).toLocaleString('en-PK')}`,
      keepEntry: keepItem,
      duplicateEntries: dupItems,
    });
  }

  // Merge any duplicate document headers (e.g., two completed sales rows with same invoice_number)
  const allGroups = [...groups, ...headerDuplicates];

  const filteredGroups =
    searchTokens.length === 0
      ? allGroups
      : allGroups.filter((g) => {
          const hay = [
            g.documentNumber,
            g.accountCode,
            g.accountName,
            g.reason,
            g.keepEntry.entryNumber,
            g.keepEntry.description,
            ...g.duplicateEntries.flatMap((d) => [d.entryNumber, d.documentNumber, d.description]),
          ]
            .join(' ')
            .toLowerCase();
          return searchTokens.every((t) => hay.includes(t));
        });

  filteredGroups.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'exact' ? -1 : 1;
    return b.excessAmount - a.excessAmount;
  });

  const uniqueAccounts = new Set<number>(scopedRows.map((r) => r.accountId));
  let totalDuplicateRowsFound = 0;
  let totalExcessDebit = 0;
  let totalExcessCredit = 0;
  let safeAutoCleanCount = 0;

  for (const g of filteredGroups) {
    totalDuplicateRowsFound += g.duplicateEntries.length;
    for (const d of g.duplicateEntries) {
      totalExcessDebit = round2Ledger(totalExcessDebit + d.debitAmount);
      totalExcessCredit = round2Ledger(totalExcessCredit + d.creditAmount);
      if (d.safeToRemoveJe) safeAutoCleanCount++;
    }
  }

  return {
    source,
    scannedLinesCount: scopedRows.length,
    scannedAccountsCount: uniqueAccounts.size,
    totalGroupsFound: filteredGroups.length,
    totalDuplicateRowsFound,
    totalExcessDebit,
    totalExcessCredit,
    safeAutoCleanCount,
    groups: filteredGroups,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Non-destructive scanner across Local SQLite ledger lines, journal entries, and source invoice/voucher headers
 * to find duplicate ledger postings such as duplicated SI-001-30-NOV-2026 entries.
 */
export function findDuplicateLedgerEntries(options?: {
  searchQuery?: string;
  accountId?: number;
  startDate?: string;
  endDate?: string;
}): LedgerDuplicateScanResult {
  const db = getDatabase();

  const rawRows = db
    .prepare(`
      SELECT
        jl.id as journalLineId,
        jl.journal_entry_id as journalEntryId,
        je.entry_number as entryNumber,
        DATE(je.entry_date) as entryDate,
        je.reference_type as referenceType,
        je.reference_id as referenceId,
        COALESCE(jl.narration, je.description, '') as description,
        je.description as headerDescription,
        jl.ledger_type as ledgerType,
        jl.debit_amount as debitAmount,
        jl.credit_amount as creditAmount,
        a.id as accountId,
        a.account_code as accountCode,
        a.account_name as accountName,
        a.account_group as accountGroup,
        CASE
          WHEN je.reference_type IN ('SALE', 'SALES') THEN COALESCE((SELECT invoice_number FROM sales WHERE id = je.reference_id LIMIT 1), '')
          WHEN je.reference_type = 'SALE_RETURN' THEN COALESCE((SELECT return_number FROM sale_returns WHERE id = je.reference_id LIMIT 1), '')
          WHEN je.reference_type = 'PURCHASE' THEN COALESCE((SELECT bill_number FROM purchases WHERE id = je.reference_id LIMIT 1), '')
          WHEN je.reference_type = 'PURCHASE_RETURN' THEN COALESCE((SELECT debit_note_number FROM purchase_returns WHERE id = je.reference_id LIMIT 1), '')
          WHEN je.reference_type = 'VOUCHER' THEN COALESCE(
            (SELECT voucher_number FROM accounting_vouchers WHERE journal_entry_id = je.id LIMIT 1),
            (SELECT voucher_number FROM payment_vouchers WHERE journal_entry_id = je.id LIMIT 1),
            (SELECT voucher_number FROM cash_book_vouchers WHERE journal_entry_id = je.id LIMIT 1),
            ''
          )
          WHEN je.reference_type = 'ADJUSTMENT' THEN COALESCE((SELECT adjustment_number FROM stock_adjustments WHERE journal_entry_id = je.id LIMIT 1), '')
          ELSE ''
        END as linkedDocNumber,
        CASE
          WHEN je.reference_type IN ('SALE', 'SALES') AND EXISTS (
            SELECT 1 FROM sales s WHERE s.id = je.reference_id AND (s.journal_entry_id = je.id OR s.payment_journal_entry_id = je.id)
          ) THEN 1
          WHEN je.reference_type = 'PURCHASE' AND EXISTS (
            SELECT 1 FROM purchases p WHERE p.id = je.reference_id AND p.journal_entry_id = je.id
          ) THEN 1
          WHEN je.reference_type = 'VOUCHER' AND (
            EXISTS (SELECT 1 FROM cash_book_vouchers cb WHERE cb.journal_entry_id = je.id)
            OR EXISTS (SELECT 1 FROM accounting_vouchers av WHERE av.journal_entry_id = je.id)
            OR EXISTS (SELECT 1 FROM payment_vouchers pv WHERE pv.journal_entry_id = je.id)
          ) THEN 1
          ELSE 0
        END as isPrimaryLinked
      FROM journal_entry_lines jl
      INNER JOIN journal_entries je ON je.id = jl.journal_entry_id
      INNER JOIN accounts a ON a.id = jl.account_id
      WHERE je.status = 'posted'
        AND ${POSTED_INVOICE_JE_FILTER_SQL}
      ORDER BY DATE(je.entry_date) ASC, je.id ASC, jl.id ASC
    `)
    .all() as Array<Record<string, any>>;

  const normalizedRows: RawAnalyzableLedgerRow[] = rawRows.map((r) => {
    const linkedDoc = String(r.linkedDocNumber || '').trim();
    const extracted =
      extractDocumentTokenFromText(r.headerDescription) || extractDocumentTokenFromText(r.description);
    return {
      journalLineId: Number(r.journalLineId),
      journalEntryId: Number(r.journalEntryId),
      entryNumber: String(r.entryNumber || ''),
      entryDate: String(r.entryDate || ''),
      referenceType: String(r.referenceType || ''),
      referenceId: r.referenceId !== null && r.referenceId !== undefined ? Number(r.referenceId) : null,
      documentNumber: linkedDoc || extracted || String(r.entryNumber || ''),
      extractedDocToken: extracted,
      accountId: Number(r.accountId),
      accountCode: String(r.accountCode || ''),
      accountName: String(r.accountName || ''),
      accountGroup: String(r.accountGroup || ''),
      ledgerType: String(r.ledgerType || 'general'),
      debitAmount: round2Ledger(r.debitAmount),
      creditAmount: round2Ledger(r.creditAmount),
      description: String(r.description || r.headerDescription || ''),
      isPrimaryLinked: Number(r.isPrimaryLinked || 0) === 1,
    };
  });

  // Also check for duplicate document headers in sales / purchases (normalized trimmed uppercase)
  const headerDupGroups: LedgerDuplicateGroup[] = [];
  const dupSalesHeaders = db
    .prepare(`
      SELECT UPPER(TRIM(invoice_number)) as norm_no, COUNT(*) as c
      FROM sales
      WHERE LOWER(TRIM(COALESCE(status, ''))) != 'cancelled'
        AND TRIM(COALESCE(invoice_number, '')) != ''
      GROUP BY UPPER(TRIM(invoice_number))
      HAVING COUNT(*) > 1
    `)
    .all() as Array<{ norm_no: string; c: number }>;

  for (const grp of dupSalesHeaders) {
    const matches = db
      .prepare(`
        SELECT s.id, s.invoice_number, s.invoice_date, s.net_total, s.customer_account_id, s.customer_name,
               s.journal_entry_id, COALESCE(a.account_code, '') as account_code
        FROM sales s
        LEFT JOIN accounts a ON a.id = s.customer_account_id
        WHERE UPPER(TRIM(s.invoice_number)) = ? AND LOWER(TRIM(COALESCE(s.status, ''))) != 'cancelled'
        ORDER BY s.id ASC
      `)
      .all(grp.norm_no) as Array<Record<string, any>>;
    if (matches.length <= 1) continue;
    const toItem = (m: Record<string, any>): LedgerDuplicateLineItem => ({
      journalLineId: 0,
      journalEntryId: Number(m.journal_entry_id || 0),
      entryNumber: String(m.invoice_number || ''),
      entryDate: String(m.invoice_date || ''),
      referenceType: 'SALE_HEADER',
      referenceId: Number(m.id),
      documentNumber: String(m.invoice_number || ''),
      accountId: Number(m.customer_account_id || 0),
      accountCode: String(m.account_code || ''),
      accountName: String(m.customer_name || 'Customer'),
      accountGroup: 'Customer',
      ledgerType: 'customer',
      debitAmount: round2Ledger(m.net_total),
      creditAmount: 0,
      description: `Duplicate Sales Invoice Header #${m.id} (${m.invoice_number})`,
      isPrimaryLinked: false,
      safeToRemoveJe: false,
      sameJournalEntryAsKeep: false,
    });
    const keepEntry = toItem(matches[0]);
    const duplicateEntries = matches.slice(1).map(toItem);
    headerDupGroups.push({
      groupKey: `HEADER::SALE::${grp.norm_no}`,
      matchType: 'DUPLICATE_DOCUMENT_HEADER',
      severity: 'exact',
      documentNumber: grp.norm_no,
      accountId: keepEntry.accountId,
      accountCode: keepEntry.accountCode,
      accountName: keepEntry.accountName,
      accountGroup: 'Customer',
      side: 'Header',
      duplicateCount: matches.length,
      excessAmount: round2Ledger(duplicateEntries.reduce((s, d) => s + d.debitAmount, 0)),
      reason: `${matches.length} Sales Invoice rows exist with invoice number "${grp.norm_no}"`,
      keepEntry,
      duplicateEntries,
    });
  }

  return analyzeNormalizedLedgerRows(normalizedRows, headerDupGroups, options, 'local_sqlite');
}

/**
 * Read-only scanner for Firebase Firestore sync batches (stores/{storeId}/syncBatches)
 * so Super Admin can detect duplicate ledger entries in cloud snapshots directly.
 */
export function findDuplicateLedgerEntriesInCloudBatches(
  batches: Array<{ tableName?: string; recordsPayload?: string }>,
  options?: {
    searchQuery?: string;
    accountId?: number;
    startDate?: string;
    endDate?: string;
  }
): LedgerDuplicateScanResult {
  const tableRows = new Map<string, Array<Record<string, any>>>();
  for (const b of batches) {
    const tName = String(b?.tableName || '').trim();
    if (!tName) continue;
    try {
      const parsed = JSON.parse(String(b?.recordsPayload || '[]'));
      if (Array.isArray(parsed)) {
        const list = tableRows.get(tName) || [];
        list.push(...parsed);
        tableRows.set(tName, list);
      }
    } catch {
      // skip malformed payload
    }
  }

  const accById = new Map<number, Record<string, any>>();
  for (const a of tableRows.get('accounts') || []) {
    accById.set(Number(a.id), a);
  }
  const jeById = new Map<number, Record<string, any>>();
  for (const je of tableRows.get('journal_entries') || []) {
    jeById.set(Number(je.id), je);
  }
  const saleById = new Map<number, Record<string, any>>();
  for (const s of tableRows.get('sales') || []) {
    saleById.set(Number(s.id), s);
  }
  const purById = new Map<number, Record<string, any>>();
  for (const p of tableRows.get('purchases') || []) {
    purById.set(Number(p.id), p);
  }
  const cbByJeId = new Map<number, Record<string, any>>();
  for (const cb of tableRows.get('cash_book_vouchers') || []) {
    if (cb.journal_entry_id) cbByJeId.set(Number(cb.journal_entry_id), cb);
  }
  const avByJeId = new Map<number, Record<string, any>>();
  for (const av of tableRows.get('accounting_vouchers') || []) {
    if (av.journal_entry_id) avByJeId.set(Number(av.journal_entry_id), av);
  }

  const normalizedRows: RawAnalyzableLedgerRow[] = [];
  for (const jl of tableRows.get('journal_entry_lines') || []) {
    const je = jeById.get(Number(jl.journal_entry_id));
    if (!je || String(je.status || '').toLowerCase() !== 'posted') continue;
    const refType = String(je.reference_type || '');
    const refId = je.reference_id !== null && je.reference_id !== undefined ? Number(je.reference_id) : null;

    if ((refType === 'SALE' || refType === 'SALES') && refId) {
      const s = saleById.get(refId);
      if (s && String(s.status || '').toLowerCase() !== 'completed') continue;
    }
    if (refType === 'PURCHASE' && refId) {
      const p = purById.get(refId);
      if (p && String(p.status || '').toLowerCase() !== 'completed') continue;
    }

    const acc = accById.get(Number(jl.account_id));
    let linkedDoc = '';
    let isPrimary = false;
    if ((refType === 'SALE' || refType === 'SALES') && refId) {
      const s = saleById.get(refId);
      linkedDoc = String(s?.invoice_number || '');
      isPrimary = Boolean(
        s && (Number(s.journal_entry_id) === Number(je.id) || Number(s.payment_journal_entry_id) === Number(je.id))
      );
    } else if (refType === 'PURCHASE' && refId) {
      const p = purById.get(refId);
      linkedDoc = String(p?.bill_number || '');
      isPrimary = Boolean(p && Number(p.journal_entry_id) === Number(je.id));
    } else if (refType === 'VOUCHER') {
      const cb = cbByJeId.get(Number(je.id));
      const av = avByJeId.get(Number(je.id));
      linkedDoc = String(av?.voucher_number || cb?.voucher_number || '');
      isPrimary = Boolean(cb || av);
    }

    const extracted =
      extractDocumentTokenFromText(je.description) || extractDocumentTokenFromText(jl.narration);

    normalizedRows.push({
      journalLineId: Number(jl.id),
      journalEntryId: Number(je.id),
      entryNumber: String(je.entry_number || ''),
      entryDate: String(je.entry_date || '').slice(0, 10),
      referenceType: refType,
      referenceId: refId,
      documentNumber: linkedDoc || extracted || String(je.entry_number || ''),
      extractedDocToken: extracted,
      accountId: Number(jl.account_id),
      accountCode: String(acc?.account_code || `ACC-${jl.account_id}`),
      accountName: String(acc?.account_name || `Account #${jl.account_id}`),
      accountGroup: String(acc?.account_group || 'General'),
      ledgerType: String(jl.ledger_type || 'general'),
      debitAmount: round2Ledger(jl.debit_amount),
      creditAmount: round2Ledger(jl.credit_amount),
      description: String(jl.narration || je.description || ''),
      isPrimaryLinked: isPrimary,
    });
  }

  return analyzeNormalizedLedgerRows(normalizedRows, [], options, 'firebase_cloud');
}

export interface ResolveDuplicateLedgerEntriesResult {
  success: boolean;
  removedJournalEntriesCount: number;
  removedJournalEntryIds: number[];
  recalculatedAccountIds: number[];
  autoReconcileReport?: LedgerIntegrityAuditReport;
}

/**
 * Safely removes verified duplicate Journal Entries and recalculates all affected account balances.
 * Refuses to remove the sole remaining JE of a completed Sale, Purchase, or Voucher unless another posted JE exists.
 */
export function resolveDuplicateLedgerEntries(params: {
  duplicateJournalEntryIds?: number[];
  runAutoReconcile?: boolean;
  resolvedBy?: string;
}): ResolveDuplicateLedgerEntriesResult {
  const db = getDatabase();
  const requestedIds = Array.from(
    new Set(
      (Array.isArray(params.duplicateJournalEntryIds) ? params.duplicateJournalEntryIds : [])
        .map((x) => Number(x))
        .filter((x) => Number.isInteger(x) && x > 0)
    )
  );

  let autoReconcileReport: LedgerIntegrityAuditReport | undefined;
  if (params.runAutoReconcile) {
    autoReconcileReport = reconcileHeldAndDuplicateLedgerEntries();
  }

  const removedJournalEntryIds: number[] = [];
  const affectedAccounts = new Set<number>();

  if (requestedIds.length > 0) {
    // Re-scan current duplicates first to guarantee we only delete JEs identified as extra duplicate entries
    const currentScan = findDuplicateLedgerEntries();
    const safeRemovableIds = new Set<number>();
    const sameSideCandidateIds = new Set<number>();
    for (const grp of currentScan.groups) {
      for (const dup of grp.duplicateEntries) {
        if (dup.journalEntryId > 0 && !dup.sameJournalEntryAsKeep) {
          sameSideCandidateIds.add(dup.journalEntryId);
          if (dup.safeToRemoveJe) {
            safeRemovableIds.add(dup.journalEntryId);
          }
        }
      }
    }

    const tx = db.transaction(() => {
      for (const jeId of requestedIds) {
        if (!sameSideCandidateIds.has(jeId)) continue;
        const jeRow = db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(jeId) as
          | Record<string, any>
          | undefined;
        if (!jeRow) continue;

        // Clear any stale pointers on sales/purchases/vouchers only if NOT the sole non-duplicated primary record
        if (!safeRemovableIds.has(jeId)) {
          // Verify another posted JE exists for the same reference or document before proceeding
          const refType = String(jeRow.reference_type || '');
          const refId = Number(jeRow.reference_id || 0);
          const otherCount =
            refId > 0
              ? Number(
                  db
                    .prepare(
                      "SELECT COUNT(*) FROM journal_entries WHERE id != ? AND reference_type = ? AND reference_id = ? AND status = 'posted'"
                    )
                    .pluck()
                    .get(jeId, refType, refId) || 0
                )
              : 0;
          if (otherCount === 0 && !safeRemovableIds.has(jeId)) {
            continue;
          }
        }

        const lines = db
          .prepare('SELECT account_id FROM journal_entry_lines WHERE journal_entry_id = ?')
          .all(jeId) as Array<{ account_id: number }>;
        for (const l of lines) {
          if (l.account_id) affectedAccounts.add(Number(l.account_id));
        }

        db.prepare('UPDATE sales SET journal_entry_id = NULL WHERE journal_entry_id = ?').run(jeId);
        db.prepare('UPDATE sales SET payment_journal_entry_id = NULL WHERE payment_journal_entry_id = ?').run(jeId);
        db.prepare('UPDATE purchases SET journal_entry_id = NULL WHERE journal_entry_id = ?').run(jeId);
        db.prepare('UPDATE cash_book_vouchers SET journal_entry_id = NULL WHERE journal_entry_id = ?').run(jeId);
        db.prepare('UPDATE accounting_vouchers SET journal_entry_id = NULL WHERE journal_entry_id = ?').run(jeId);

        db.prepare('DELETE FROM journal_entry_lines WHERE journal_entry_id = ?').run(jeId);
        const delRes = db.prepare('DELETE FROM journal_entries WHERE id = ?').run(jeId);
        if (Number(delRes.changes || 0) > 0) {
          removedJournalEntryIds.push(jeId);
        }
      }

      for (const accId of affectedAccounts) {
        recalculateAccountBalance(accId);
      }

      if (removedJournalEntryIds.length > 0) {
        try {
          db.prepare(
            `INSERT INTO auth_audit_logs (username, action, status, details)
             VALUES (?, 'RESOLVE_DUPLICATE_LEDGER_ENTRIES', 'success', ?)`
          ).run(
            params.resolvedBy || 'Super Admin',
            `Removed ${removedJournalEntryIds.length} duplicate Journal Entries (${removedJournalEntryIds.join(', ')}) and recalculated ${affectedAccounts.size} accounts.`
          );
        } catch {
          // audit log optional
        }
      }
    });

    tx();
  }

  return {
    success: true,
    removedJournalEntriesCount: removedJournalEntryIds.length,
    removedJournalEntryIds,
    recalculatedAccountIds: Array.from(affectedAccounts),
    autoReconcileReport,
  };
}

