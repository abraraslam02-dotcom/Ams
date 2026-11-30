import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDatabase } from '../db/connection.ts';

export const crosstabAnalyticsRouter = Router();

const round2 = (n: unknown): number => {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
};

let indexesEnsured = false;

function ensureAnalyticsIndexes() {
  if (indexesEnsured) return;
  try {
    const db = getDatabase();
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_crosstab_sales_status_date ON sales(status, invoice_date);
      CREATE INDEX IF NOT EXISTS idx_crosstab_sales_cust_town ON sales(customer_account_id, town_name);
      CREATE INDEX IF NOT EXISTS idx_crosstab_sale_items_sale_item ON sale_items(sale_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_crosstab_sale_returns_status_date ON sale_returns(status, return_date);
      CREATE INDEX IF NOT EXISTS idx_crosstab_sale_ret_items_ret_item ON sale_return_items(sale_return_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_crosstab_purchases_status_date ON purchases(status, bill_date);
      CREATE INDEX IF NOT EXISTS idx_crosstab_purchase_items_pur_item ON purchase_items(purchase_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_crosstab_pur_returns_status_date ON purchase_returns(status, return_date);
      CREATE INDEX IF NOT EXISTS idx_crosstab_pur_ret_items_ret_item ON purchase_return_items(purchase_return_id, item_id);
    `);
    indexesEnsured = true;
  } catch (err) {
    console.warn('[CrosstabAnalytics] Index check warning:', err);
  }
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function formatMonthLabel(ym: string): string {
  const parts = String(ym || '').split('-');
  if (parts.length !== 2) return ym || 'Unknown';
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  if (!y || m < 1 || m > 12) return ym;
  return `${MONTH_SHORT_NAMES[m - 1]} ${y}`;
}

export interface CrosstabQueryFilters {
  fromDate: string;
  toDate: string;
  town: string;
  customerId: string;
  customerName: string;
  itemCode: string;
  itemName: string;
  category: string;
  company: string;
  salesman: string;
  transactionType: 'ALL' | 'SALE' | 'SALE_RETURN' | 'PURCHASE' | 'PURCHASE_RETURN';
  invoiceType: string;
  // Optional drilldown exact dimension filters
  exactItemKey?: string;
  exactItemCode?: string;
  exactTown?: string;
  exactMonth?: string;
  exactCustomerKey?: string;
  exactCompany?: string;
  exactSalesman?: string;
  exactCategory?: string;
  exactTxType?: string;
}

function parseFiltersFromQuery(q: Record<string, any>): CrosstabQueryFilters {
  const rawTxType = String(q.transactionType || 'ALL').trim().toUpperCase();
  const normalizedTxType =
    rawTxType === 'SALES'
      ? 'SALE'
      : rawTxType === 'SALES_RETURN'
      ? 'SALE_RETURN'
      : rawTxType;
  const validTxTypes = ['ALL', 'SALE', 'SALE_RETURN', 'PURCHASE', 'PURCHASE_RETURN'];
  const transactionType = (
    validTxTypes.includes(normalizedTxType) ? normalizedTxType : 'ALL'
  ) as CrosstabQueryFilters['transactionType'];

  const pickOpt = (a: unknown, b?: unknown): string | undefined => {
    const val = a !== undefined && a !== '' ? a : b;
    return val !== undefined && String(val).trim() !== '' ? String(val).trim() : undefined;
  };

  return {
    fromDate: String(q.fromDate || '').trim(),
    toDate: String(q.toDate || '').trim(),
    town: String(q.town || '').trim(),
    customerId: String(q.customerId || q.customer || '').trim(),
    customerName: String(q.customerName || '').trim(),
    itemCode: String(q.itemCode || '').trim(),
    itemName: String(q.itemName || '').trim(),
    category: String(q.category || '').trim(),
    company: String(q.company || '').trim(),
    salesman: String(q.salesman || '').trim(),
    transactionType,
    invoiceType: String(q.invoiceType || '').trim(),
    exactItemKey: pickOpt(q.drill_item, q.exactItemKey),
    exactItemCode: pickOpt(q.drill_item_code, q.exactItemCode),
    exactTown: pickOpt(q.drill_town, q.exactTown),
    exactMonth: pickOpt(q.drill_month, q.exactMonth),
    exactCustomerKey: pickOpt(q.drill_customer, q.exactCustomerKey),
    exactCompany: pickOpt(q.drill_company, q.exactCompany),
    exactSalesman: pickOpt(q.drill_salesman, q.exactSalesman),
    exactCategory: pickOpt(q.drill_category, q.exactCategory),
    exactTxType: pickOpt(q.drill_tx_type, q.exactTxType),
  };
}

/**
 * Unified SQLite CTE returning normalized atomic transaction lines across:
 * 1) Completed Sales (SALE)
 * 2) Completed Sales Returns (SALE_RETURN)
 * 3) Completed Purchases (PURCHASE)
 * 4) Completed Purchase Returns (PURCHASE_RETURN)
 *
 * Uses exact prorated invoice discounts and historical FIFO/purchase unit cost where available.
 */
function buildUnifiedLinesCte(): string {
  return `
    WITH unified_lines AS (
      -- 1. COMPLETED SALES LINES
      SELECT
        'SALE' AS tx_kind,
        s.id AS tx_id,
        si.id AS line_id,
        DATE(s.invoice_date) AS tx_date,
        SUBSTR(DATE(s.invoice_date), 1, 7) AS month_key,
        COALESCE(s.invoice_number, '') AS doc_number,
        COALESCE(s.invoice_type, 'Retail') AS invoice_type,
        COALESCE(s.customer_account_id, 0) AS party_id,
        COALESCE(NULLIF(TRIM(a.account_code), ''), 'CUS-WALKIN') AS party_code,
        COALESCE(NULLIF(TRIM(s.customer_name), ''), NULLIF(TRIM(a.account_name), ''), 'Walk-in Cash Customer') AS customer_name,
        COALESCE(NULLIF(TRIM(s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'Unspecified Town') AS town_name,
        COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(s.salesman), ''), NULLIF(TRIM(a.assigned_salesman_name), ''), 'Counter Sales') AS salesman_name,
        COALESCE(si.item_id, i.id, 0) AS item_id,
        COALESCE(NULLIF(TRIM(i.item_code), ''), NULLIF(TRIM(si.item_code), ''), 'UNASSIGNED') AS item_code,
        COALESCE(NULLIF(TRIM(i.item_name), ''), NULLIF(TRIM(si.item_name), ''), 'Unspecified Item') AS item_name,
        COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(si.company_name), ''), 'General') AS company_name,
        COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS category_name,
        COALESCE(NULLIF(TRIM(i.packing), ''), NULLIF(TRIM(si.packing), ''), '1x1') AS packing,
        CASE
          WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0
          THEN COALESCE(si.units_per_pack, i.units_per_pack, 1)
          ELSE 1
        END AS upp,
        COALESCE(si.quantity, 0) AS pack_qty,
        COALESCE(si.loose_quantity, 0) AS loose_qty,
        (
          COALESCE(si.quantity, 0) +
          (COALESCE(si.loose_quantity, 0) * 1.0 / (CASE WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(si.units_per_pack, i.units_per_pack, 1) ELSE 1 END))
        ) AS sales_qty,
        COALESCE(si.unit_price, 0) AS unit_rate,
        COALESCE(si.gross_amount, 0) AS gross_sales_amount,
        (
          COALESCE(si.discount_amount, 0) +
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
          END
        ) AS discount_amount,
        (
          COALESCE(si.line_total, 0) -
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
          END
        ) AS billed_net_sales_amount,
        0.0 AS sales_return_qty,
        0.0 AS sales_return_amount,
        0.0 AS purchase_qty,
        0.0 AS purchase_amount,
        0.0 AS purchase_return_qty,
        0.0 AS purchase_return_amount,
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
        END AS resolved_unit_cost,
        CASE
          WHEN COALESCE(si.total_units, 0) > 0 THEN COALESCE(si.total_units, 0)
          ELSE (
            COALESCE(si.quantity, 0) * (CASE WHEN COALESCE(si.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(si.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
            + COALESCE(si.loose_quantity, 0)
          )
        END AS line_total_units
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      LEFT JOIN items i ON (si.item_id = i.id OR (COALESCE(si.item_id, 0) = 0 AND LOWER(TRIM(si.item_code)) = LOWER(TRIM(i.item_code))))
      LEFT JOIN item_variants iv ON si.variant_id = iv.id
      LEFT JOIN inventory inv ON si.inventory_id = inv.id
      LEFT JOIN accounts a ON s.customer_account_id = a.id
      LEFT JOIN salesmen sal ON s.salesman_id = sal.id
      WHERE LOWER(TRIM(COALESCE(s.status, ''))) IN ('completed', 'posted')

      UNION ALL

      -- 2. COMPLETED SALES RETURN LINES
      SELECT
        'SALE_RETURN' AS tx_kind,
        sr.id AS tx_id,
        sri.id AS line_id,
        DATE(sr.return_date) AS tx_date,
        SUBSTR(DATE(sr.return_date), 1, 7) AS month_key,
        COALESCE(sr.return_number, '') AS doc_number,
        COALESCE(orig_s.invoice_type, 'Retail') AS invoice_type,
        COALESCE(sr.customer_account_id, orig_s.customer_account_id, 0) AS party_id,
        COALESCE(NULLIF(TRIM(a.account_code), ''), 'CUS-WALKIN') AS party_code,
        COALESCE(NULLIF(TRIM(sr.customer_name), ''), NULLIF(TRIM(orig_s.customer_name), ''), NULLIF(TRIM(a.account_name), ''), 'Walk-in Cash Customer') AS customer_name,
        COALESCE(NULLIF(TRIM(orig_s.town_name), ''), NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'Unspecified Town') AS town_name,
        COALESCE(NULLIF(TRIM(sal.full_name), ''), NULLIF(TRIM(sal.name), ''), NULLIF(TRIM(orig_s.salesman), ''), NULLIF(TRIM(a.assigned_salesman_name), ''), 'Counter Sales') AS salesman_name,
        COALESCE(sri.item_id, i.id, 0) AS item_id,
        COALESCE(NULLIF(TRIM(i.item_code), ''), NULLIF(TRIM(sri.item_code), ''), 'UNASSIGNED') AS item_code,
        COALESCE(NULLIF(TRIM(i.item_name), ''), NULLIF(TRIM(sri.item_name), ''), 'Unspecified Item') AS item_name,
        COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(sri.company_name), ''), 'General') AS company_name,
        COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS category_name,
        COALESCE(NULLIF(TRIM(i.packing), ''), NULLIF(TRIM(sri.packing), ''), '1x1') AS packing,
        CASE
          WHEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) > 0
          THEN COALESCE(sri.units_per_pack, i.units_per_pack, 1)
          ELSE 1
        END AS upp,
        COALESCE(sri.return_pack_qty, 0) AS pack_qty,
        COALESCE(sri.return_loose_qty, 0) AS loose_qty,
        0.0 AS sales_qty,
        COALESCE(sri.return_rate, 0) AS unit_rate,
        0.0 AS gross_sales_amount,
        0.0 AS discount_amount,
        0.0 AS billed_net_sales_amount,
        (
          COALESCE(sri.return_pack_qty, 0) +
          (COALESCE(sri.return_loose_qty, 0) * 1.0 / (CASE WHEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) ELSE 1 END))
        ) AS sales_return_qty,
        COALESCE(sri.line_total, 0) AS sales_return_amount,
        0.0 AS purchase_qty,
        0.0 AS purchase_amount,
        0.0 AS purchase_return_qty,
        0.0 AS purchase_return_amount,
        CASE
          WHEN COALESCE(orig_si.cost_price_per_unit, 0) > 0 THEN orig_si.cost_price_per_unit
          WHEN COALESCE(inv.pack_cost, 0) > 0 THEN
            inv.pack_cost * 1.0 / (CASE WHEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
          WHEN COALESCE(iv.purchase_price, i.purchase_price, 0) > 0 THEN
            COALESCE(iv.purchase_price, i.purchase_price, 0) * 1.0 / (CASE WHEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
          ELSE 0
        END AS resolved_unit_cost,
        CASE
          WHEN COALESCE(sri.returned_units, 0) > 0 THEN COALESCE(sri.returned_units, 0)
          ELSE (
            COALESCE(sri.return_pack_qty, 0) * (CASE WHEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(sri.units_per_pack, i.units_per_pack, 1) ELSE 1 END)
            + COALESCE(sri.return_loose_qty, 0)
          )
        END AS line_total_units
      FROM sale_return_items sri
      JOIN sale_returns sr ON sri.sale_return_id = sr.id
      LEFT JOIN sales orig_s ON sr.original_sale_id = orig_s.id
      LEFT JOIN sale_items orig_si ON sri.original_sale_item_id = orig_si.id
      LEFT JOIN items i ON (sri.item_id = i.id OR (COALESCE(sri.item_id, 0) = 0 AND LOWER(TRIM(sri.item_code)) = LOWER(TRIM(i.item_code))))
      LEFT JOIN item_variants iv ON sri.variant_id = iv.id
      LEFT JOIN inventory inv ON sri.inventory_id = inv.id
      LEFT JOIN accounts a ON COALESCE(sr.customer_account_id, orig_s.customer_account_id) = a.id
      LEFT JOIN salesmen sal ON COALESCE(orig_s.salesman_id, a.assigned_salesman_id) = sal.id
      WHERE LOWER(TRIM(COALESCE(sr.status, ''))) IN ('completed', 'posted')

      UNION ALL

      -- 3. COMPLETED PURCHASE LINES
      SELECT
        'PURCHASE' AS tx_kind,
        p.id AS tx_id,
        pi.id AS line_id,
        DATE(p.bill_date) AS tx_date,
        SUBSTR(DATE(p.bill_date), 1, 7) AS month_key,
        COALESCE(p.bill_number, '') AS doc_number,
        'Purchase' AS invoice_type,
        COALESCE(p.supplier_account_id, 0) AS party_id,
        COALESCE(NULLIF(TRIM(a.account_code), ''), 'SUP-000') AS party_code,
        COALESCE(NULLIF(TRIM(a.account_name), ''), 'Unspecified Supplier') AS customer_name,
        COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'Unspecified Town') AS town_name,
        COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), 'Procurement') AS salesman_name,
        COALESCE(pi.item_id, i.id, 0) AS item_id,
        COALESCE(NULLIF(TRIM(i.item_code), ''), NULLIF(TRIM(pi.item_code), ''), 'UNASSIGNED') AS item_code,
        COALESCE(NULLIF(TRIM(i.item_name), ''), NULLIF(TRIM(pi.item_name), ''), 'Unspecified Item') AS item_name,
        COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pi.company_name), ''), 'General') AS company_name,
        COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS category_name,
        COALESCE(NULLIF(TRIM(i.packing), ''), NULLIF(TRIM(pi.packing), ''), '1x1') AS packing,
        CASE
          WHEN COALESCE(pi.units_per_pack, i.units_per_pack, 1) > 0
          THEN COALESCE(pi.units_per_pack, i.units_per_pack, 1)
          ELSE 1
        END AS upp,
        COALESCE(pi.quantity, 0) AS pack_qty,
        COALESCE(pi.loose_quantity, 0) AS loose_qty,
        0.0 AS sales_qty,
        COALESCE(pi.purchase_rate, 0) AS unit_rate,
        0.0 AS gross_sales_amount,
        0.0 AS discount_amount,
        0.0 AS billed_net_sales_amount,
        0.0 AS sales_return_qty,
        0.0 AS sales_return_amount,
        (
          COALESCE(pi.quantity, 0) +
          (COALESCE(pi.loose_quantity, 0) * 1.0 / (CASE WHEN COALESCE(pi.units_per_pack, i.units_per_pack, 1) > 0 THEN COALESCE(pi.units_per_pack, i.units_per_pack, 1) ELSE 1 END))
        ) AS purchase_qty,
        COALESCE(pi.line_total, 0) AS purchase_amount,
        0.0 AS purchase_return_qty,
        0.0 AS purchase_return_amount,
        0.0 AS resolved_unit_cost,
        0.0 AS line_total_units
      FROM purchase_items pi
      JOIN purchases p ON pi.purchase_id = p.id
      LEFT JOIN items i ON (pi.item_id = i.id OR (COALESCE(pi.item_id, 0) = 0 AND LOWER(TRIM(pi.item_code)) = LOWER(TRIM(i.item_code))))
      LEFT JOIN accounts a ON p.supplier_account_id = a.id
      WHERE LOWER(TRIM(COALESCE(p.status, ''))) IN ('completed', 'posted')

      UNION ALL

      -- 4. COMPLETED PURCHASE RETURN LINES
      SELECT
        'PURCHASE_RETURN' AS tx_kind,
        pr.id AS tx_id,
        pri.id AS line_id,
        DATE(pr.return_date) AS tx_date,
        SUBSTR(DATE(pr.return_date), 1, 7) AS month_key,
        COALESCE(pr.debit_note_number, '') AS doc_number,
        'Purchase Return' AS invoice_type,
        COALESCE(pr.supplier_account_id, 0) AS party_id,
        COALESCE(NULLIF(TRIM(a.account_code), ''), 'SUP-000') AS party_code,
        COALESCE(NULLIF(TRIM(a.account_name), ''), 'Unspecified Supplier') AS customer_name,
        COALESCE(NULLIF(TRIM(a.town_name), ''), NULLIF(TRIM(a.city), ''), 'Unspecified Town') AS town_name,
        COALESCE(NULLIF(TRIM(a.assigned_salesman_name), ''), 'Procurement') AS salesman_name,
        COALESCE(pri.item_id, i.id, 0) AS item_id,
        COALESCE(NULLIF(TRIM(i.item_code), ''), NULLIF(TRIM(pri.item_code), ''), 'UNASSIGNED') AS item_code,
        COALESCE(NULLIF(TRIM(i.item_name), ''), NULLIF(TRIM(pri.item_name), ''), 'Unspecified Item') AS item_name,
        COALESCE(NULLIF(TRIM(i.company_name), ''), NULLIF(TRIM(pri.company_name), ''), 'General') AS company_name,
        COALESCE(NULLIF(TRIM(i.category), ''), 'General') AS category_name,
        COALESCE(NULLIF(TRIM(i.packing), ''), NULLIF(TRIM(pri.packing), ''), '1x1') AS packing,
        CASE
          WHEN COALESCE(pri.units_per_pack, i.units_per_pack, 1) > 0
          THEN COALESCE(pri.units_per_pack, i.units_per_pack, 1)
          ELSE 1
        END AS upp,
        COALESCE(pri.return_quantity, 0) AS pack_qty,
        0.0 AS loose_qty,
        0.0 AS sales_qty,
        COALESCE(pri.debit_unit_rate, 0) AS unit_rate,
        0.0 AS gross_sales_amount,
        0.0 AS discount_amount,
        0.0 AS billed_net_sales_amount,
        0.0 AS sales_return_qty,
        0.0 AS sales_return_amount,
        0.0 AS purchase_qty,
        0.0 AS purchase_amount,
        COALESCE(pri.return_quantity, 0) AS purchase_return_qty,
        COALESCE(pri.line_total, 0) AS purchase_return_amount,
        0.0 AS resolved_unit_cost,
        0.0 AS line_total_units
      FROM purchase_return_items pri
      JOIN purchase_returns pr ON pri.purchase_return_id = pr.id
      LEFT JOIN items i ON (pri.item_id = i.id OR (COALESCE(pri.item_id, 0) = 0 AND LOWER(TRIM(pri.item_code)) = LOWER(TRIM(i.item_code))))
      LEFT JOIN accounts a ON pr.supplier_account_id = a.id
      WHERE LOWER(TRIM(COALESCE(pr.status, ''))) IN ('completed', 'posted')
    )
  `;
}

function buildWhereClause(filters: CrosstabQueryFilters): {
  whereSql: string;
  params: Array<string | number>;
} {
  const conds: string[] = ['1=1'];
  const params: Array<string | number> = [];

  if (filters.fromDate) {
    conds.push('DATE(ul.tx_date) >= DATE(?)');
    params.push(filters.fromDate);
  }
  if (filters.toDate) {
    conds.push('DATE(ul.tx_date) <= DATE(?)');
    params.push(filters.toDate);
  }
  if (filters.town && filters.town.toUpperCase() !== 'ALL') {
    conds.push('LOWER(TRIM(ul.town_name)) = LOWER(TRIM(?))');
    params.push(filters.town);
  }
  if (filters.customerId && filters.customerId.toUpperCase() !== 'ALL') {
    const numId = Number(filters.customerId);
    if (Number.isFinite(numId) && numId > 0) {
      conds.push('ul.party_id = ?');
      params.push(numId);
    } else {
      conds.push('LOWER(TRIM(ul.customer_name)) = LOWER(TRIM(?))');
      params.push(filters.customerId);
    }
  }
  if (filters.customerName) {
    conds.push('LOWER(ul.customer_name) LIKE LOWER(?)');
    params.push(`%${filters.customerName}%`);
  }
  if (filters.itemCode && filters.itemCode.toUpperCase() !== 'ALL') {
    conds.push('LOWER(ul.item_code) LIKE LOWER(?)');
    params.push(`%${filters.itemCode}%`);
  }
  if (filters.itemName) {
    conds.push('(LOWER(ul.item_name) LIKE LOWER(?) OR LOWER(ul.item_code) LIKE LOWER(?))');
    params.push(`%${filters.itemName}%`, `%${filters.itemName}%`);
  }
  if (filters.category && filters.category.toUpperCase() !== 'ALL') {
    conds.push('LOWER(TRIM(ul.category_name)) = LOWER(TRIM(?))');
    params.push(filters.category);
  }
  if (filters.company && filters.company.toUpperCase() !== 'ALL') {
    conds.push('LOWER(TRIM(ul.company_name)) = LOWER(TRIM(?))');
    params.push(filters.company);
  }
  if (filters.salesman && filters.salesman.toUpperCase() !== 'ALL') {
    conds.push('LOWER(TRIM(ul.salesman_name)) = LOWER(TRIM(?))');
    params.push(filters.salesman);
  }
  if (filters.transactionType && filters.transactionType !== 'ALL') {
    conds.push('ul.tx_kind = ?');
    params.push(filters.transactionType);
  }
  if (filters.invoiceType && filters.invoiceType.toUpperCase() !== 'ALL') {
    conds.push('LOWER(TRIM(ul.invoice_type)) = LOWER(TRIM(?))');
    params.push(filters.invoiceType);
  }

  // Exact drilldown coordinates when double-clicking a matrix cell or clicking a chart segment
  if (filters.exactItemCode) {
    conds.push('LOWER(TRIM(ul.item_code)) = LOWER(TRIM(?))');
    params.push(filters.exactItemCode);
  } else if (filters.exactItemKey) {
    conds.push(
      "(LOWER(TRIM(ul.item_code || ' - ' || ul.item_name)) = LOWER(TRIM(?)) OR LOWER(TRIM(ul.item_code || ' — ' || ul.item_name)) = LOWER(TRIM(?)) OR LOWER(TRIM(ul.item_code)) = LOWER(TRIM(?)) OR LOWER(TRIM(ul.item_name)) = LOWER(TRIM(?)))"
    );
    params.push(
      filters.exactItemKey,
      filters.exactItemKey,
      filters.exactItemKey,
      filters.exactItemKey
    );
  }
  if (filters.exactTown) {
    conds.push('LOWER(TRIM(ul.town_name)) = LOWER(TRIM(?))');
    params.push(filters.exactTown);
  }
  if (filters.exactMonth) {
    conds.push('ul.month_key = ?');
    params.push(filters.exactMonth);
  }
  if (filters.exactCustomerKey) {
    conds.push('LOWER(TRIM(ul.customer_name)) = LOWER(TRIM(?))');
    params.push(filters.exactCustomerKey);
  }
  if (filters.exactCompany) {
    conds.push('LOWER(TRIM(ul.company_name)) = LOWER(TRIM(?))');
    params.push(filters.exactCompany);
  }
  if (filters.exactSalesman) {
    conds.push('LOWER(TRIM(ul.salesman_name)) = LOWER(TRIM(?))');
    params.push(filters.exactSalesman);
  }
  if (filters.exactCategory) {
    conds.push('LOWER(TRIM(ul.category_name)) = LOWER(TRIM(?))');
    params.push(filters.exactCategory);
  }
  if (filters.exactTxType) {
    conds.push('UPPER(TRIM(ul.tx_kind)) = UPPER(TRIM(?))');
    params.push(filters.exactTxType);
  }

  return {
    whereSql: `WHERE ${conds.join(' AND ')}`,
    params,
  };
}

/**
 * GET /api/crosstab-analytics/meta
 * Returns all dropdown options for Advanced Filters (Towns, Customers, Items, Categories, Companies, Salesmen, Invoice Types, Date Bounds)
 */
crosstabAnalyticsRouter.get('/meta', (_req: Request, res: Response) => {
  try {
    ensureAnalyticsIndexes();
    const db = getDatabase();

    const townsRows = db
      .prepare(`
        SELECT DISTINCT TRIM(town_name) AS town_name FROM (
          SELECT town_name FROM towns WHERE town_name IS NOT NULL AND TRIM(town_name) != ''
          UNION
          SELECT town_name FROM accounts WHERE town_name IS NOT NULL AND TRIM(town_name) != ''
          UNION
          SELECT city AS town_name FROM accounts WHERE city IS NOT NULL AND TRIM(city) != ''
          UNION
          SELECT town_name FROM sales WHERE town_name IS NOT NULL AND TRIM(town_name) != ''
        )
        WHERE town_name IS NOT NULL AND TRIM(town_name) != ''
        ORDER BY town_name COLLATE NOCASE ASC
      `)
      .all() as Array<{ town_name: string }>;

    const customerRows = db
      .prepare(`
        SELECT
          id,
          COALESCE(account_code, '') AS account_code,
          COALESCE(account_name, '') AS account_name,
          COALESCE(NULLIF(TRIM(town_name), ''), NULLIF(TRIM(city), ''), 'Unspecified Town') AS town_name,
          COALESCE(account_group, main_group, '') AS account_group
        FROM accounts
        WHERE LOWER(COALESCE(account_group, '')) LIKE '%customer%'
           OR LOWER(COALESCE(account_type, '')) LIKE '%customer%'
           OR LOWER(COALESCE(account_code, '')) LIKE 'cus-%'
           OR id IN (SELECT DISTINCT customer_account_id FROM sales WHERE customer_account_id IS NOT NULL)
        ORDER BY account_name COLLATE NOCASE ASC
      `)
      .all() as Array<Record<string, any>>;

    const itemRows = db
      .prepare(`
        SELECT
          id,
          COALESCE(item_code, '') AS item_code,
          COALESCE(item_name, '') AS item_name,
          COALESCE(NULLIF(TRIM(company_name), ''), 'General') AS company_name,
          COALESCE(NULLIF(TRIM(category), ''), 'General') AS category,
          COALESCE(NULLIF(TRIM(packing), ''), '1x1') AS packing
        FROM items
        ORDER BY item_name COLLATE NOCASE ASC
      `)
      .all() as Array<Record<string, any>>;

    const categoryRows = db
      .prepare(`
        SELECT DISTINCT COALESCE(NULLIF(TRIM(category), ''), 'General') AS category
        FROM items
        ORDER BY category COLLATE NOCASE ASC
      `)
      .all() as Array<{ category: string }>;

    const companyRows = db
      .prepare(`
        SELECT DISTINCT company_name FROM (
          SELECT COALESCE(NULLIF(TRIM(company_name), ''), 'General') AS company_name FROM items
          UNION
          SELECT COALESCE(NULLIF(TRIM(company_name), ''), 'General') AS company_name FROM sale_items
          UNION
          SELECT COALESCE(NULLIF(TRIM(company_name), ''), 'General') AS company_name FROM purchase_items
        )
        WHERE company_name IS NOT NULL AND TRIM(company_name) != ''
        ORDER BY company_name COLLATE NOCASE ASC
      `)
      .all() as Array<{ company_name: string }>;

    const salesmanRows = db
      .prepare(`
        SELECT DISTINCT salesman_name FROM (
          SELECT COALESCE(NULLIF(TRIM(full_name), ''), NULLIF(TRIM(name), '')) AS salesman_name FROM salesmen
          UNION
          SELECT TRIM(salesman) AS salesman_name FROM sales WHERE salesman IS NOT NULL AND TRIM(salesman) != ''
          UNION
          SELECT TRIM(assigned_salesman_name) AS salesman_name FROM accounts WHERE assigned_salesman_name IS NOT NULL AND TRIM(assigned_salesman_name) != ''
        )
        WHERE salesman_name IS NOT NULL AND TRIM(salesman_name) != ''
        ORDER BY salesman_name COLLATE NOCASE ASC
      `)
      .all() as Array<{ salesman_name: string }>;

    const invoiceTypeRows = db
      .prepare(`
        SELECT DISTINCT COALESCE(NULLIF(TRIM(invoice_type), ''), 'Retail') AS invoice_type
        FROM sales
        ORDER BY invoice_type COLLATE NOCASE ASC
      `)
      .all() as Array<{ invoice_type: string }>;

    const dateBounds = db
      .prepare(`
        SELECT
          MIN(dt) AS min_date,
          MAX(dt) AS max_date
        FROM (
          SELECT MIN(DATE(invoice_date)) AS dt FROM sales WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('completed', 'posted')
          UNION ALL
          SELECT MAX(DATE(invoice_date)) AS dt FROM sales WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('completed', 'posted')
          UNION ALL
          SELECT MIN(DATE(bill_date)) AS dt FROM purchases WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('completed', 'posted')
          UNION ALL
          SELECT MAX(DATE(bill_date)) AS dt FROM purchases WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('completed', 'posted')
        )
        WHERE dt IS NOT NULL
      `)
      .get() as { min_date: string | null; max_date: string | null } | undefined;

    res.json({
      success: true,
      towns: townsRows.map((r) => r.town_name),
      customers: customerRows,
      items: itemRows,
      categories: categoryRows.map((r) => r.category),
      companies: companyRows.map((r) => r.company_name),
      salesmen: salesmanRows.map((r) => r.salesman_name),
      invoiceTypes: Array.from(
        new Set(['Retail', 'Wholesale', ...invoiceTypeRows.map((r) => r.invoice_type)])
      ),
      dateBounds: {
        min_date: dateBounds?.min_date || null,
        max_date: dateBounds?.max_date || null,
        minDate: dateBounds?.min_date || null,
        maxDate: dateBounds?.max_date || null,
      },
    });
  } catch (err: unknown) {
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

/**
 * Helper to execute the aggregated multi-dimensional query for a given filter set
 */
function runAggregatedAnalyticsQuery(filters: CrosstabQueryFilters) {
  const db = getDatabase();
  const cte = buildUnifiedLinesCte();
  const { whereSql, params } = buildWhereClause(filters);

  const sql = `
    ${cte}
    SELECT
      ul.item_id,
      ul.item_code,
      ul.item_name,
      (ul.item_code || ' - ' || ul.item_name) AS dim_item,
      (ul.item_code || ' — ' || ul.item_name) AS item_display,
      ul.packing,
      ul.town_name AS dim_town,
      ul.town_name,
      ul.month_key AS dim_month,
      ul.month_key,
      ul.party_id,
      ul.party_code,
      ul.customer_name AS dim_customer,
      ul.customer_name,
      ul.company_name AS dim_company,
      ul.company_name,
      ul.salesman_name AS dim_salesman,
      ul.salesman_name,
      ul.category_name AS dim_category,
      ul.category_name,
      COUNT(DISTINCT CASE WHEN ul.tx_kind = 'SALE' THEN ul.tx_id END) AS sale_invoice_count,
      COUNT(DISTINCT ul.tx_id || ':' || ul.tx_kind) AS total_tx_count,
      COUNT(DISTINCT ul.tx_id || ':' || ul.tx_kind) AS tx_count,
      COUNT(*) AS line_count,
      ROUND(SUM(ul.sales_qty), 2) AS sales_qty,
      ROUND(SUM(ul.gross_sales_amount), 2) AS gross_sales_amount,
      ROUND(SUM(ul.discount_amount), 2) AS discount_amount,
      ROUND(SUM(ul.billed_net_sales_amount), 2) AS billed_net_sales_amount,
      ROUND(SUM(ul.sales_return_qty), 2) AS sales_return_qty,
      ROUND(SUM(ul.sales_return_amount), 2) AS sales_return_amount,
      ROUND(SUM(ul.billed_net_sales_amount - ul.sales_return_amount), 2) AS net_sales_amount,
      ROUND(SUM(ul.sales_qty - ul.sales_return_qty), 2) AS net_sales_qty,
      ROUND(SUM(ul.purchase_qty), 2) AS purchase_qty,
      ROUND(SUM(ul.purchase_amount), 2) AS purchase_amount,
      ROUND(SUM(ul.purchase_return_qty), 2) AS purchase_return_qty,
      ROUND(SUM(ul.purchase_return_amount), 2) AS purchase_return_amount,
      SUM(CASE WHEN ul.tx_kind IN ('SALE', 'SALE_RETURN') THEN 1 ELSE 0 END) AS sale_or_ret_lines,
      SUM(CASE WHEN ul.tx_kind IN ('SALE', 'SALE_RETURN') AND ul.resolved_unit_cost > 0 THEN 1 ELSE 0 END) AS reliable_cost_lines,
      ROUND(
        SUM(
          CASE
            WHEN ul.tx_kind = 'SALE' AND ul.resolved_unit_cost > 0
            THEN ul.billed_net_sales_amount - (ul.line_total_units * ul.resolved_unit_cost)
            WHEN ul.tx_kind = 'SALE_RETURN' AND ul.resolved_unit_cost > 0
            THEN -1.0 * (ul.sales_return_amount - (ul.line_total_units * ul.resolved_unit_cost))
            ELSE 0
          END
        ),
        2
      ) AS gross_profit
    FROM unified_lines ul
    ${whereSql}
    GROUP BY
      ul.item_code,
      ul.item_name,
      ul.town_name,
      ul.month_key,
      ul.customer_name,
      ul.company_name,
      ul.salesman_name,
      ul.category_name
    ORDER BY
      ul.month_key ASC,
      ul.town_name COLLATE NOCASE ASC,
      ul.item_name COLLATE NOCASE ASC
  `;

  const cells = db.prepare(sql).all(...params) as Array<Record<string, any>>;

  const summary = {
    tx_count: 0,
    line_count: 0,
    sales_qty: 0,
    gross_sales_amount: 0,
    discount_amount: 0,
    billed_net_sales_amount: 0,
    sales_return_qty: 0,
    sales_return_amount: 0,
    net_sales_amount: 0,
    net_sales_qty: 0,
    purchase_qty: 0,
    purchase_amount: 0,
    purchase_return_qty: 0,
    purchase_return_amount: 0,
    gross_profit: 0,
    sale_or_ret_lines: 0,
    total_sales_lines: 0,
    reliable_cost_lines: 0,
    has_reliable_cost: true,
    total_cells: cells.length,
  };

  for (const c of cells) {
    c.month_label = formatMonthLabel(String(c.month_key || ''));
    c.total_sales_lines = Number(c.sale_or_ret_lines || 0);
    c.has_reliable_cost =
      Number(c.sale_or_ret_lines || 0) === 0 ||
      Number(c.reliable_cost_lines || 0) >= Number(c.sale_or_ret_lines || 0);

    summary.tx_count += Number(c.tx_count || 0);
    summary.line_count += Number(c.line_count || 0);
    summary.sales_qty = round2(summary.sales_qty + Number(c.sales_qty || 0));
    summary.gross_sales_amount = round2(
      summary.gross_sales_amount + Number(c.gross_sales_amount || 0)
    );
    summary.discount_amount = round2(summary.discount_amount + Number(c.discount_amount || 0));
    summary.billed_net_sales_amount = round2(
      summary.billed_net_sales_amount + Number(c.billed_net_sales_amount || 0)
    );
    summary.sales_return_qty = round2(summary.sales_return_qty + Number(c.sales_return_qty || 0));
    summary.sales_return_amount = round2(
      summary.sales_return_amount + Number(c.sales_return_amount || 0)
    );
    summary.net_sales_amount = round2(summary.net_sales_amount + Number(c.net_sales_amount || 0));
    summary.net_sales_qty = round2(summary.net_sales_qty + Number(c.net_sales_qty || 0));
    summary.purchase_qty = round2(summary.purchase_qty + Number(c.purchase_qty || 0));
    summary.purchase_amount = round2(summary.purchase_amount + Number(c.purchase_amount || 0));
    summary.purchase_return_qty = round2(
      summary.purchase_return_qty + Number(c.purchase_return_qty || 0)
    );
    summary.purchase_return_amount = round2(
      summary.purchase_return_amount + Number(c.purchase_return_amount || 0)
    );
    summary.gross_profit = round2(summary.gross_profit + Number(c.gross_profit || 0));
    summary.sale_or_ret_lines += Number(c.sale_or_ret_lines || 0);
    summary.total_sales_lines += Number(c.sale_or_ret_lines || 0);
    summary.reliable_cost_lines += Number(c.reliable_cost_lines || 0);
  }

  summary.has_reliable_cost =
    summary.sale_or_ret_lines === 0 || summary.reliable_cost_lines > 0;

  return { cells, summary };
}

/**
 * Computes previous period [prevFrom, prevTo] of identical duration for period comparison
 */
function computePreviousPeriodBounds(
  fromDate: string,
  toDate: string
): { prevFrom: string; prevTo: string } | null {
  if (!fromDate || !toDate) return null;
  const sParts = fromDate.split('-').map(Number);
  const eParts = toDate.split('-').map(Number);
  if (sParts.length !== 3 || eParts.length !== 3) return null;
  const sDate = new Date(sParts[0], sParts[1] - 1, sParts[2]);
  const eDate = new Date(eParts[0], eParts[1] - 1, eParts[2]);
  if (Number.isNaN(sDate.getTime()) || Number.isNaN(eDate.getTime()) || sDate > eDate) {
    return null;
  }
  const days = Math.max(1, Math.round((eDate.getTime() - sDate.getTime()) / 86400000) + 1);
  const pEnd = new Date(sDate.getFullYear(), sDate.getMonth(), sDate.getDate() - 1);
  const pStart = new Date(pEnd.getFullYear(), pEnd.getMonth(), pEnd.getDate() - (days - 1));
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;
  return { prevFrom: fmt(pStart), prevTo: fmt(pEnd) };
}

/**
 * GET /api/crosstab-analytics/query
 * Returns multi-dimensional aggregated cells, summary totals, and previous-period comparison
 */
crosstabAnalyticsRouter.get('/query', (req: Request, res: Response) => {
  try {
    ensureAnalyticsIndexes();
    const filters = parseFiltersFromQuery(req.query as Record<string, any>);
    const { cells, summary } = runAggregatedAnalyticsQuery(filters);

    let previousPeriod: {
      fromDate: string;
      toDate: string;
      summary: typeof summary;
      monthlyMap: Record<
        string,
        {
          sales_qty: number;
          net_sales_amount: number;
          gross_sales_amount: number;
          purchase_amount: number;
          sales_return_amount: number;
        }
      >;
    } | null = null;

    const prevBounds = computePreviousPeriodBounds(filters.fromDate, filters.toDate);
    if (prevBounds) {
      const prevRes = runAggregatedAnalyticsQuery({
        ...filters,
        fromDate: prevBounds.prevFrom,
        toDate: prevBounds.prevTo,
      });
      const monthlyMap: Record<
        string,
        {
          sales_qty: number;
          net_sales_amount: number;
          gross_sales_amount: number;
          purchase_amount: number;
          sales_return_amount: number;
        }
      > = {};
      for (const c of prevRes.cells) {
        const mk = String(c.month_key || '');
        if (!monthlyMap[mk]) {
          monthlyMap[mk] = {
            sales_qty: 0,
            net_sales_amount: 0,
            gross_sales_amount: 0,
            purchase_amount: 0,
            sales_return_amount: 0,
          };
        }
        monthlyMap[mk].sales_qty = round2(monthlyMap[mk].sales_qty + Number(c.sales_qty || 0));
        monthlyMap[mk].net_sales_amount = round2(
          monthlyMap[mk].net_sales_amount + Number(c.net_sales_amount || 0)
        );
        monthlyMap[mk].gross_sales_amount = round2(
          monthlyMap[mk].gross_sales_amount + Number(c.gross_sales_amount || 0)
        );
        monthlyMap[mk].purchase_amount = round2(
          monthlyMap[mk].purchase_amount + Number(c.purchase_amount || 0)
        );
        monthlyMap[mk].sales_return_amount = round2(
          monthlyMap[mk].sales_return_amount + Number(c.sales_return_amount || 0)
        );
      }
      previousPeriod = {
        fromDate: prevBounds.prevFrom,
        toDate: prevBounds.prevTo,
        summary: prevRes.summary,
        monthlyMap,
      };
    }

    res.json({
      success: true,
      filters,
      summary,
      previousPeriod,
      cells,
    });
  } catch (err: unknown) {
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

/**
 * GET /api/crosstab-analytics/drilldown
 * Returns exact transaction rows contributing to a double-clicked Crosstab cell or clicked Chart bar/point/segment
 */
crosstabAnalyticsRouter.get('/drilldown', (req: Request, res: Response) => {
  try {
    ensureAnalyticsIndexes();
    const db = getDatabase();
    const filters = parseFiltersFromQuery(req.query as Record<string, any>);
    const measure = String(req.query.measure || 'sales_qty').trim();

    // Filter tx_kind based on selected measure if transactionType is ALL
    let measureKindClause = '';
    if (filters.transactionType === 'ALL') {
      if (
        measure === 'sales_qty' ||
        measure === 'gross_sales_amount' ||
        measure === 'discount_amount'
      ) {
        measureKindClause = " AND ul.tx_kind = 'SALE' ";
      } else if (measure === 'sales_return_qty' || measure === 'sales_return_amount') {
        measureKindClause = " AND ul.tx_kind = 'SALE_RETURN' ";
      } else if (measure === 'purchase_qty' || measure === 'purchase_amount') {
        measureKindClause = " AND ul.tx_kind = 'PURCHASE' ";
      } else if (measure === 'purchase_return_qty' || measure === 'purchase_return_amount') {
        measureKindClause = " AND ul.tx_kind = 'PURCHASE_RETURN' ";
      } else if (
        measure === 'net_sales_amount' ||
        measure === 'net_sales_qty' ||
        measure === 'gross_profit'
      ) {
        measureKindClause = " AND ul.tx_kind IN ('SALE', 'SALE_RETURN') ";
      }
    }

    const cte = buildUnifiedLinesCte();
    const { whereSql, params } = buildWhereClause(filters);

    const sql = `
      ${cte}
      SELECT
        ul.tx_kind,
        ul.tx_kind AS tx_type,
        ul.tx_id,
        ul.tx_id AS invoice_id,
        ul.line_id,
        ul.tx_date AS invoice_date,
        ul.month_key,
        ul.doc_number AS invoice_number,
        ul.invoice_type,
        ul.party_id AS customer_id,
        ul.party_code AS customer_code,
        ul.customer_name,
        ul.town_name,
        ul.salesman_name,
        ul.item_id,
        ul.item_code,
        ul.item_name,
        ul.company_name,
        ul.category_name,
        ul.category_name AS item_category,
        ul.packing,
        ROUND(ul.pack_qty, 2) AS pack_qty,
        ROUND(ul.loose_qty, 2) AS loose_qty,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' THEN ul.sales_qty
            WHEN ul.tx_kind = 'SALE_RETURN' THEN -1.0 * ul.sales_return_qty
            WHEN ul.tx_kind = 'PURCHASE' THEN ul.purchase_qty
            WHEN ul.tx_kind = 'PURCHASE_RETURN' THEN -1.0 * ul.purchase_return_qty
            ELSE 0
          END,
          2
        ) AS signed_quantity,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' THEN ul.sales_qty
            WHEN ul.tx_kind = 'SALE_RETURN' THEN ul.sales_return_qty
            WHEN ul.tx_kind = 'PURCHASE' THEN ul.purchase_qty
            WHEN ul.tx_kind = 'PURCHASE_RETURN' THEN ul.purchase_return_qty
            ELSE 0
          END,
          2
        ) AS quantity,
        ROUND(ul.unit_rate, 2) AS rate,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' THEN ul.gross_sales_amount
            WHEN ul.tx_kind = 'SALE_RETURN' THEN ul.sales_return_amount
            WHEN ul.tx_kind = 'PURCHASE' THEN ul.purchase_amount
            WHEN ul.tx_kind = 'PURCHASE_RETURN' THEN ul.purchase_return_amount
            ELSE 0
          END,
          2
        ) AS gross_amount,
        ROUND(ul.discount_amount, 2) AS discount_amount,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' THEN ul.billed_net_sales_amount
            WHEN ul.tx_kind = 'SALE_RETURN' THEN -1.0 * ul.sales_return_amount
            WHEN ul.tx_kind = 'PURCHASE' THEN ul.purchase_amount
            WHEN ul.tx_kind = 'PURCHASE_RETURN' THEN -1.0 * ul.purchase_return_amount
            ELSE 0
          END,
          2
        ) AS signed_net_amount,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' THEN ul.billed_net_sales_amount
            WHEN ul.tx_kind = 'SALE_RETURN' THEN ul.sales_return_amount
            WHEN ul.tx_kind = 'PURCHASE' THEN ul.purchase_amount
            WHEN ul.tx_kind = 'PURCHASE_RETURN' THEN ul.purchase_return_amount
            ELSE 0
          END,
          2
        ) AS net_amount,
        ROUND(
          CASE
            WHEN ul.tx_kind = 'SALE' AND ul.resolved_unit_cost > 0
            THEN ul.billed_net_sales_amount - (ul.line_total_units * ul.resolved_unit_cost)
            WHEN ul.tx_kind = 'SALE_RETURN' AND ul.resolved_unit_cost > 0
            THEN -1.0 * (ul.sales_return_amount - (ul.line_total_units * ul.resolved_unit_cost))
            ELSE 0
          END,
          2
        ) AS gross_profit,
        CASE WHEN ul.resolved_unit_cost > 0 THEN 1 ELSE 0 END AS has_reliable_cost
      FROM unified_lines ul
      ${whereSql} ${measureKindClause}
      ORDER BY ul.tx_date DESC, ul.tx_id DESC, ul.line_id ASC
      LIMIT 2500
    `;

    const transactions = db.prepare(sql).all(...params) as Array<Record<string, any>>;

    const totals = transactions.reduce(
      (acc, r) => {
        const isNeg =
          (measure === 'net_sales_amount' ||
            measure === 'net_sales_qty' ||
            measure === 'gross_profit') &&
          r.tx_kind === 'SALE_RETURN';
        acc.count += 1;
        acc.quantity = round2(
          acc.quantity + (isNeg ? Number(r.signed_quantity || 0) : Number(r.quantity || 0))
        );
        acc.gross_amount = round2(
          acc.gross_amount + (isNeg ? -Number(r.gross_amount || 0) : Number(r.gross_amount || 0))
        );
        acc.discount_amount = round2(acc.discount_amount + Number(r.discount_amount || 0));
        acc.net_amount = round2(
          acc.net_amount + (isNeg ? Number(r.signed_net_amount || 0) : Number(r.net_amount || 0))
        );
        acc.gross_profit = round2(acc.gross_profit + Number(r.gross_profit || 0));
        return acc;
      },
      {
        count: 0,
        quantity: 0,
        gross_amount: 0,
        discount_amount: 0,
        net_amount: 0,
        gross_profit: 0,
      }
    );

    res.json({
      success: true,
      measure,
      count: transactions.length,
      totals,
      transactions,
    });
  } catch (err: unknown) {
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
