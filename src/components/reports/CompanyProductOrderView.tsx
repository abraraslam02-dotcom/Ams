import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Printer,
  Search,
  Building2,
  ArrowUpDown,
  CheckSquare,
  Square,
  RefreshCw,
  FileText,
  ChevronDown,
  X,
  PackageCheck,
} from 'lucide-react';
import { api } from '../../services/api';
import { formatAppDate, getPakistanDateISO } from '../../utils/formatters';

interface CompanyCatalogItem {
  id: number;
  item_code: string;
  item_name: string;
  generic_name?: string;
  company_name: string;
  packing?: string;
  price: number;
  stock: number;
  offerText: string;
}

type SortField = 'item_code' | 'item_name';
type SortDirection = 'asc' | 'desc';

interface RenderRowCompany {
  type: 'company';
  companyName: string;
  count: number;
}

interface RenderRowItem {
  type: 'item';
  item: CompanyCatalogItem;
  serial: number;
}

type CatalogRenderRow = RenderRowCompany | RenderRowItem;

const FIELD_PREFS_STORAGE_KEY = 'ams_company_order_sheet_fields_v1';

interface VisibleFieldsConfig {
  showSerial: boolean;
  showCode: boolean;
  showPrice: boolean;
  showOffer: boolean;
  showRemarks: boolean;
}

const DEFAULT_FIELDS_CONFIG: VisibleFieldsConfig = {
  showSerial: false,
  showCode: false,
  showPrice: false,
  showOffer: true,
  showRemarks: true,
};

function loadSavedFieldsConfig(): VisibleFieldsConfig {
  try {
    const raw = localStorage.getItem(FIELD_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_FIELDS_CONFIG;
    const parsed = JSON.parse(raw);
    return {
      showSerial: Boolean(parsed?.showSerial),
      showCode: Boolean(parsed?.showCode),
      showPrice: Boolean(parsed?.showPrice),
      showOffer: parsed?.showOffer !== undefined ? Boolean(parsed.showOffer) : true,
      showRemarks: parsed?.showRemarks !== undefined ? Boolean(parsed.showRemarks) : true,
    };
  } catch {
    return DEFAULT_FIELDS_CONFIG;
  }
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatOfferLabel(o: Record<string, any>): string {
  const offerType = String(o.offer_type || '').trim();
  const minQty = Number(o.min_quantity || 0);
  if (offerType === 'bonus_quantity') {
    return `${minQty}+${Number(o.bonus_quantity || 0)}`;
  }
  if (offerType === 'percentage_discount') {
    const pct = Number(o.discount_percent || 0);
    return `${pct}%`;
  }
  if (offerType === 'fixed_discount') {
    return `${Number(o.fixed_discount_amount || 0)} OFF`;
  }
  if (Array.isArray(o.gift_items) && o.gift_items.length > 0) {
    return o.gift_items
      .map((g: any) => `Gift x${g.gift_quantity || 1}`)
      .join(', ');
  }
  return String(o.offer_name || '').trim();
}

function extractItemStock(it: Record<string, any>): number {
  const raw =
    it.consolidated_stock_packs !== undefined && it.consolidated_stock_packs !== null
      ? Number(it.consolidated_stock_packs)
      : it.current_stock !== undefined && it.current_stock !== null
      ? Number(it.current_stock)
      : Number(it.opening_stock ?? 0);
  return Number.isFinite(raw) ? raw : 0;
}

function buildGroupedRenderRows(items: CompanyCatalogItem[]): CatalogRenderRow[] {
  const groups = new Map<string, { displayName: string; items: CompanyCatalogItem[] }>();
  for (const it of items) {
    const rawName = String(it.company_name || 'GENERAL').trim() || 'GENERAL';
    const key = rawName.replace(/\s+/g, ' ').toLowerCase();
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(it);
    } else {
      groups.set(key, { displayName: rawName.toUpperCase(), items: [it] });
    }
  }

  const rows: CatalogRenderRow[] = [];
  let serial = 0;
  for (const group of groups.values()) {
    rows.push({
      type: 'company',
      companyName: group.displayName,
      count: group.items.length,
    });
    for (const item of group.items) {
      serial += 1;
      rows.push({
        type: 'item',
        item,
        serial,
      });
    }
  }
  return rows;
}

function splitRowsInto3ColPages(
  rows: CatalogRenderRow[],
  maxRowsPerCol: number
): Array<[CatalogRenderRow[], CatalogRenderRow[], CatalogRenderRow[]]> {
  if (rows.length === 0) return [];

  // First build sequential columns with orphan-company-header prevention
  const allCols: CatalogRenderRow[][] = [];
  let cursor = 0;
  while (cursor < rows.length) {
    let end = Math.min(rows.length, cursor + maxRowsPerCol);
    // Avoid ending a column with an orphaned company header
    if (end > cursor + 1 && end < rows.length && rows[end - 1].type === 'company') {
      end -= 1;
    }
    allCols.push(rows.slice(cursor, end));
    cursor = end;
  }

  // Group into pages of 3 columns
  const pages: Array<[CatalogRenderRow[], CatalogRenderRow[], CatalogRenderRow[]]> = [];
  for (let i = 0; i < allCols.length; i += 3) {
    pages.push([allCols[i] || [], allCols[i + 1] || [], allCols[i + 2] || []]);
  }
  return pages;
}

export const CompanyProductOrderView: React.FC = () => {
  const [storeTitle, setStoreTitle] = useState<string>('ABRAR MEDICAL STORE');
  const [companiesList, setCompaniesList] = useState<string[]>([]);
  const [itemsMaster, setItemsMaster] = useState<Array<Record<string, any>>>([]);
  const [offersList, setOffersList] = useState<Array<Record<string, any>>>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // 1-to-many company selection
  const [selectedCompanies, setSelectedCompanies] = useState<string[]>([]);
  const [companyDropdownOpen, setCompanyDropdownOpen] = useState<boolean>(false);
  const [companyFilterText, setCompanyFilterText] = useState<string>('');
  const companyDropdownRef = useRef<HTMLDivElement | null>(null);

  // Item search, Stock > 0 toggle, sort, orientation, field visibility, and row selection
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [onlyInStock, setOnlyInStock] = useState<boolean>(false);
  const [sortField, setSortField] = useState<SortField>('item_name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [printOrientation, setPrintOrientation] = useState<'portrait' | 'landscape'>('portrait');
  const [fieldsConfig, setFieldsConfig] = useState<VisibleFieldsConfig>(loadSavedFieldsConfig);
  const [selectedItemIds, setSelectedItemIds] = useState<Set<number>>(new Set());
  const prevSelectedCompaniesRef = useRef<string[]>([]);

  const printDate = getPakistanDateISO();

  const updateFieldsConfig = (updater: (prev: VisibleFieldsConfig) => VisibleFieldsConfig) => {
    setFieldsConfig((prev) => {
      const next = updater(prev);
      try {
        localStorage.setItem(FIELD_PREFS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  // Clear obsolete draft from old incorrect Order Form if present
  useEffect(() => {
    try {
      localStorage.removeItem('ams_printable_order_form_draft_v1');
    } catch {
      // ignore
    }
  }, []);

  // Close multi-company dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        companyDropdownRef.current &&
        !companyDropdownRef.current.contains(event.target as Node)
      ) {
        setCompanyDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const loadCatalogData = useCallback(async () => {
    try {
      setLoading(true);
      const [settingsRes, companiesRes, itemsRes, offersRes] = await Promise.all([
        api.getCompanySettings().catch(() => null),
        api.getItemCompanies().catch(() => ({ companies: [] })),
        api.getItems({ status: 'Active' }).catch(() => ({ data: [] })),
        api.getTradeOffers().catch(() => ({ offers: [] })),
      ]);

      if (settingsRes) {
        const s = (settingsRes as any).data || settingsRes;
        const name = String(s?.store_name || s?.company_name || '').trim();
        if (name) {
          setStoreTitle(name.toUpperCase());
        }
      }

      const rawItems: Array<Record<string, any>> = Array.isArray((itemsRes as any)?.data)
        ? (itemsRes as any).data
        : Array.isArray((itemsRes as any)?.items)
        ? (itemsRes as any).items
        : [];
      setItemsMaster(rawItems);

      const rawOffers: Array<Record<string, any>> = Array.isArray(offersRes?.offers)
        ? offersRes.offers
        : [];
      setOffersList(
        rawOffers.filter((o) => !o.status || String(o.status).toLowerCase() === 'active')
      );

      // Combine Company Master list with any company_name found on active items (case-insensitive dedup)
      const companyMap = new Map<string, string>();
      const masterCompanies: string[] = Array.isArray(companiesRes?.companies)
        ? companiesRes.companies
        : [];
      for (const c of masterCompanies) {
        const clean = String(c || '').trim().replace(/\s+/g, ' ');
        if (clean && !companyMap.has(clean.toLowerCase())) {
          companyMap.set(clean.toLowerCase(), clean);
        }
      }
      for (const it of rawItems) {
        const clean = String(it?.company_name || '').trim().replace(/\s+/g, ' ');
        if (clean && !companyMap.has(clean.toLowerCase())) {
          companyMap.set(clean.toLowerCase(), clean);
        }
      }
      const sortedCompanies = Array.from(companyMap.values()).sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' })
      );
      setCompaniesList(sortedCompanies);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadCatalogData();
  }, [loadCatalogData]);

  // Item counts per company (total and stock > 0) for dropdown visibility
  const companyStatsMap = useMemo(() => {
    const map = new Map<string, { total: number; inStock: number }>();
    for (const it of itemsMaster) {
      const compKey = String(it?.company_name || '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (!compKey) continue;
      const entry = map.get(compKey) || { total: 0, inStock: 0 };
      entry.total += 1;
      if (extractItemStock(it) > 0) {
        entry.inStock += 1;
      }
      map.set(compKey, entry);
    }
    return map;
  }, [itemsMaster]);

  // Build active offer lookup by item_id and by company_name
  const { itemOfferMap, companyOfferMap } = useMemo(() => {
    const byItem = new Map<number, string>();
    const byCompany = new Map<string, string>();
    for (const o of offersList) {
      const label = formatOfferLabel(o);
      if (!label) continue;
      const itemId = Number(o.item_id || 0);
      if (itemId > 0) {
        const existing = byItem.get(itemId);
        byItem.set(itemId, existing ? `${existing} | ${label}` : label);
      } else if (o.company_name) {
        const compKey = String(o.company_name).trim().toLowerCase();
        if (compKey && !byCompany.has(compKey)) {
          byCompany.set(compKey, label);
        }
      }
    }
    return { itemOfferMap: byItem, companyOfferMap: byCompany };
  }, [offersList]);

  const selectedCompaniesKeySet = useMemo(() => {
    return new Set(selectedCompanies.map((c) => c.trim().toLowerCase()));
  }, [selectedCompanies]);

  // Items strictly belonging to any of the selected companies (1 to many)
  const companyItems = useMemo<CompanyCatalogItem[]>(() => {
    if (selectedCompaniesKeySet.size === 0) return [];

    return itemsMaster
      .filter((it) => {
        const compKey = String(it?.company_name || '').trim().replace(/\s+/g, ' ').toLowerCase();
        return Boolean(compKey) && selectedCompaniesKeySet.has(compKey);
      })
      .map((it) => {
        const id = Number(it.id || 0);
        const compName = String(it.company_name || '').trim();
        const compKey = compName.replace(/\s+/g, ' ').toLowerCase();
        const sellingPrice = Number(
          it.retail_price || it.wholesale_price || it.trade_price || 0
        );
        const itemDisc = Number(it.discount_percent || 0);
        const activeOffer = itemOfferMap.get(id) || companyOfferMap.get(compKey) || '';
        const offerText = activeOffer || (itemDisc > 0 ? `${itemDisc}%` : 'TP');
        return {
          id,
          item_code: String(it.item_code || '').trim(),
          item_name: String(it.item_name || '').trim(),
          generic_name: String(it.generic_name || '').trim(),
          company_name: compName,
          packing: String(it.packing || '').trim(),
          price: Number.isFinite(sellingPrice) ? sellingPrice : 0,
          stock: extractItemStock(it),
          offerText,
        };
      });
  }, [itemsMaster, selectedCompaniesKeySet, itemOfferMap, companyOfferMap]);

  // Automatically check all items of newly added companies without discarding manual selections
  useEffect(() => {
    const prevSet = new Set(prevSelectedCompaniesRef.current.map((c) => c.toLowerCase()));
    const currSet = new Set(selectedCompanies.map((c) => c.toLowerCase()));
    prevSelectedCompaniesRef.current = selectedCompanies;

    if (selectedCompanies.length === 0) {
      setSelectedItemIds(new Set());
      return;
    }

    const addedCompanies = new Set(
      selectedCompanies
        .map((c) => c.trim().toLowerCase())
        .filter((k) => !prevSet.has(k))
    );
    const removedAny = Array.from(prevSet).some((k) => !currSet.has(k));

    setSelectedItemIds((prev) => {
      const validIds = new Set(companyItems.map((it) => it.id));
      const next = new Set<number>();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
      });
      if (addedCompanies.size > 0 || (prev.size === 0 && !removedAny)) {
        companyItems.forEach((it) => {
          const k = it.company_name.trim().replace(/\s+/g, ' ').toLowerCase();
          if (addedCompanies.has(k) || prev.size === 0) {
            next.add(it.id);
          }
        });
      }
      return next;
    });
  }, [selectedCompanies, companyItems]);

  // Filter (Stock > 0 if enabled + Search) + Sort items grouped by Company Name then Item Code/Name
  const filteredAndSortedItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = companyItems.filter((it) => {
      if (onlyInStock && it.stock <= 0) return false;
      if (!q) return true;
      return (
        it.item_code.toLowerCase().includes(q) ||
        it.item_name.toLowerCase().includes(q) ||
        it.company_name.toLowerCase().includes(q) ||
        (it.generic_name || '').toLowerCase().includes(q)
      );
    });

    return [...filtered].sort((a, b) => {
      const compCmp = a.company_name.localeCompare(b.company_name, undefined, {
        sensitivity: 'base',
      });
      if (compCmp !== 0) return compCmp;
      const valA = sortField === 'item_code' ? a.item_code : a.item_name;
      const valB = sortField === 'item_code' ? b.item_code : b.item_name;
      const cmp = valA.localeCompare(valB, undefined, { numeric: true, sensitivity: 'base' });
      return sortDirection === 'asc' ? cmp : -cmp;
    });
  }, [companyItems, onlyInStock, searchQuery, sortField, sortDirection]);

  const inStockCompanyCount = useMemo(
    () => companyItems.filter((it) => it.stock > 0).length,
    [companyItems]
  );

  // Items to display in the printable sheet (strictly user-selected visible items in current sort order)
  const printableItems = useMemo(() => {
    return filteredAndSortedItems.filter((it) => selectedItemIds.has(it.id));
  }, [filteredAndSortedItems, selectedItemIds]);

  const allVisibleSelected =
    filteredAndSortedItems.length > 0 &&
    filteredAndSortedItems.every((it) => selectedItemIds.has(it.id));

  const filteredCompanyOptions = useMemo(() => {
    const q = companyFilterText.trim().toLowerCase();
    if (!q) return companiesList;
    return companiesList.filter((c) => c.toLowerCase().includes(q));
  }, [companiesList, companyFilterText]);

  const handleToggleCompany = (companyName: string) => {
    const clean = companyName.trim();
    const targetLower = clean.toLowerCase();
    setSelectedCompanies((prev) => {
      const exists = prev.some((c) => c.toLowerCase() === targetLower);
      if (exists) {
        return prev.filter((c) => c.toLowerCase() !== targetLower);
      }
      return [...prev, clean];
    });
  };

  const handleSelectAllCompanies = () => {
    setSelectedCompanies(companiesList);
  };

  const handleClearCompanies = () => {
    setSelectedCompanies([]);
    setSearchQuery('');
  };

  const handleToggleSelectAllVisible = () => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        filteredAndSortedItems.forEach((it) => next.delete(it.id));
      } else {
        filteredAndSortedItems.forEach((it) => next.add(it.id));
      }
      return next;
    });
  };

  const handleToggleItem = (id: number) => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleToggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const companiesHeadingLabel =
    selectedCompanies.length === 1
      ? selectedCompanies[0]
      : selectedCompanies.length === companiesList.length && companiesList.length > 0
      ? `ALL COMPANIES (${selectedCompanies.length})`
      : selectedCompanies.join(', ');

  // Rows per column: ~68 rows per column in A4 Portrait (~204 items/page), ~46 in Landscape
  const maxRowsPerColumn = printOrientation === 'portrait' ? 68 : 44;

  // Grouped rows for screen preview (balanced into 3 side-by-side columns)
  const previewGroupedRows = useMemo(
    () => buildGroupedRenderRows(filteredAndSortedItems),
    [filteredAndSortedItems]
  );

  const previewColumnSlices = useMemo(() => {
    const total = previewGroupedRows.length;
    if (total === 0) return [[], [], []] as [CatalogRenderRow[], CatalogRenderRow[], CatalogRenderRow[]];
    const perCol = Math.max(1, Math.ceil(total / 3));
    let split1 = perCol;
    if (split1 < total && split1 > 1 && previewGroupedRows[split1 - 1]?.type === 'company') {
      split1 -= 1;
    }
    let split2 = Math.min(total, split1 + perCol);
    if (split2 < total && split2 > split1 + 1 && previewGroupedRows[split2 - 1]?.type === 'company') {
      split2 -= 1;
    }
    return [
      previewGroupedRows.slice(0, split1),
      previewGroupedRows.slice(split1, split2),
      previewGroupedRows.slice(split2),
    ] as [CatalogRenderRow[], CatalogRenderRow[], CatalogRenderRow[]];
  }, [previewGroupedRows]);

  const printableGroupedRows = useMemo(
    () => buildGroupedRenderRows(printableItems),
    [printableItems]
  );

  const printablePages = useMemo(
    () => splitRowsInto3ColPages(printableGroupedRows, maxRowsPerColumn),
    [printableGroupedRows, maxRowsPerColumn]
  );

  const activeColCount =
    1 +
    (fieldsConfig.showSerial ? 1 : 0) +
    (fieldsConfig.showCode ? 1 : 0) +
    (fieldsConfig.showPrice ? 1 : 0) +
    (fieldsConfig.showOffer ? 1 : 0) +
    (fieldsConfig.showRemarks ? 1 : 0);

  // Direct A4 3-Column Print via hidden iframe (matches reference Offer List layout)
  const handleDirectPrint = () => {
    if (selectedCompanies.length === 0 || printableItems.length === 0) return;

    const formattedDate = formatAppDate(printDate);
    const isLandscape = printOrientation === 'landscape';
    const pages = splitRowsInto3ColPages(printableGroupedRows, maxRowsPerColumn);
    const totalPages = Math.max(1, pages.length);

    const renderColumnTableHtml = (colEntries: CatalogRenderRow[]) => {
      if (colEntries.length === 0) return '';
      const rowsHtml = colEntries
        .map((entry) => {
          if (entry.type === 'company') {
            return `
              <tr class="company-row">
                <td colspan="${activeColCount}">${escapeHtml(entry.companyName)} (${entry.count})</td>
              </tr>
            `;
          }
          const { item, serial } = entry;
          return `
            <tr>
              ${fieldsConfig.showSerial ? `<td class="col-sno">${serial}</td>` : ''}
              ${fieldsConfig.showCode ? `<td class="col-code">${escapeHtml(item.item_code)}</td>` : ''}
              <td class="col-name">${escapeHtml(item.item_name.toUpperCase())}</td>
              ${fieldsConfig.showPrice ? `<td class="col-price">${item.price > 0 ? Math.round(item.price) : ''}</td>` : ''}
              ${fieldsConfig.showOffer ? `<td class="col-offer">${escapeHtml(item.offerText || 'TP')}</td>` : ''}
              ${fieldsConfig.showRemarks ? `<td class="col-remarks"></td>` : ''}
            </tr>
          `;
        })
        .join('');

      return `
        <table class="col-table">
          <thead>
            <tr>
              ${fieldsConfig.showSerial ? '<th class="col-sno">#</th>' : ''}
              ${fieldsConfig.showCode ? '<th class="col-code">CODE</th>' : ''}
              <th class="col-name">ITEM</th>
              ${fieldsConfig.showPrice ? '<th class="col-price">S.PRICE</th>' : ''}
              ${fieldsConfig.showOffer ? '<th class="col-offer">OFFER</th>' : ''}
              ${fieldsConfig.showRemarks ? '<th class="col-remarks">REMARKS</th>' : ''}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      `;
    };

    const pagesHtml = pages
      .map(
        (cols, pageIdx) => `
        <div class="print-page${pageIdx < pages.length - 1 ? ' page-break' : ''}">
          <div class="page-header">
            <div class="header-left">
              <div class="store-heading">${escapeHtml(storeTitle)}</div>
              <div class="list-title">OFFER LIST</div>
              <div class="list-meta">List Date: ${escapeHtml(formattedDate)}${
                onlyInStock ? ' &bull; Stock &gt; 0' : ''
              }${
                selectedCompanies.length <= 3
                  ? ` &bull; ${escapeHtml(companiesHeadingLabel)}`
                  : ` &bull; ${selectedCompanies.length} Companies`
              }</div>
            </div>
            <div class="header-right">
              Page# ${pageIdx + 1} of ${totalPages}, Dated: ${escapeHtml(formattedDate)}
            </div>
          </div>
          <div class="three-col-grid">
            ${cols.map((col) => `<div class="col-wrap">${renderColumnTableHtml(col)}</div>`).join('')}
          </div>
        </div>
      `
      )
      .join('');

    // Dynamic column widths based on enabled optional fields
    const snoW = fieldsConfig.showSerial ? 7 : 0;
    const codeW = fieldsConfig.showCode ? 14 : 0;
    const priceW = fieldsConfig.showPrice ? 12 : 0;
    const offerW = fieldsConfig.showOffer ? 17 : 0;
    const remW = fieldsConfig.showRemarks ? 19 : 0;
    const nameW = Math.max(25, 100 - snoW - codeW - priceW - offerW - remW);
    const hasManyFields = activeColCount >= 5;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(storeTitle)} - Offer List (${escapeHtml(formattedDate)})</title>
  <style>
    @page {
      size: A4 ${isLandscape ? 'landscape' : 'portrait'};
      margin: 5mm 5mm 5mm 5mm;
    }
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      font-family: Arial, Helvetica, 'Segoe UI', sans-serif;
      color: #000000;
      background: #ffffff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-page {
      width: 100%;
    }
    .page-break {
      page-break-after: always;
      break-after: page;
    }
    .page-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 3px;
      gap: 8px;
    }
    .header-left {
      min-width: 0;
    }
    .store-heading {
      font-size: 13px;
      font-weight: 800;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: #000000;
      line-height: 1.15;
    }
    .list-title {
      font-size: 16px;
      font-weight: 900;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: #000000;
      line-height: 1.1;
      margin-top: 1px;
    }
    .list-meta {
      font-size: 8px;
      font-weight: 700;
      color: #111827;
      margin-top: 2px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 135mm;
    }
    .header-right {
      font-size: 8.5px;
      font-weight: 600;
      color: #111827;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .three-col-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 3mm;
      align-items: start;
      width: 100%;
    }
    .col-wrap {
      min-width: 0;
      width: 100%;
    }
    table.col-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }
    table.col-table thead th {
      background: #ffffff;
      color: #000000;
      font-size: ${hasManyFields ? '6.2px' : '7.5px'};
      font-weight: 800;
      text-transform: uppercase;
      padding: 2px 2px;
      border: 0.75px solid #64748b;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
    }
    table.col-table th.col-sno { width: ${snoW}%; }
    table.col-table th.col-code { width: ${codeW}%; }
    table.col-table th.col-name { width: ${nameW}%; }
    table.col-table th.col-price { width: ${priceW}%; }
    table.col-table th.col-offer { width: ${offerW}%; }
    table.col-table th.col-remarks { width: ${remW}%; }

    table.col-table tbody td {
      border: 0.6px solid #94a3b8;
      padding: 1px 2.5px;
      font-size: ${hasManyFields ? '6.1px' : '7px'};
      line-height: 1.15;
      vertical-align: middle;
      height: 12.2px;
      color: #000000;
    }
    table.col-table tr.company-row td {
      text-align: center;
      font-weight: 800;
      font-size: ${hasManyFields ? '6.8px' : '7.8px'};
      text-transform: uppercase;
      background: #ffffff;
      color: #000000;
      padding: 1.5px 2px;
      height: 13.5px;
      border: 0.75px solid #64748b;
    }
    table.col-table tbody td.col-sno {
      text-align: center;
      font-weight: 700;
    }
    table.col-table tbody td.col-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    table.col-table tbody td.col-name {
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: left;
    }
    table.col-table tbody td.col-price {
      text-align: right;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-weight: 600;
      white-space: nowrap;
    }
    table.col-table tbody td.col-offer {
      text-align: left;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    table.col-table tbody td.col-remarks {
      background: #ffffff;
    }
  </style>
</head>
<body>
  ${pagesHtml}
</body>
</html>`;

    const existing = document.getElementById('ams-company-order-sheet-print-frame');
    if (existing) existing.remove();

    const iframe = document.createElement('iframe');
    iframe.id = 'ams-company-order-sheet-print-frame';
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.style.visibility = 'hidden';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    if (!doc || !iframe.contentWindow) {
      iframe.remove();
      return;
    }

    doc.open();
    doc.write(html);
    doc.close();

    window.setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } finally {
        window.setTimeout(() => {
          iframe.remove();
        }, 1500);
      }
    }, 150);
  };

  return (
    <div className="space-y-4 font-sans">
      {/* Control Toolbar (Hidden when printing) */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 text-white space-y-3 print:hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-extrabold flex items-center gap-2 text-white">
              <FileText className="w-4 h-4 text-emerald-400" />
              <span>Company-Wise Product Order / Offer List (3-Column A4 Sheet)</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Select 1 to many companies, filter by Stock &gt; 0 if needed, and print a compact 3-column Offer / Order List grouped by company.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700 text-[11px]">
              <button
                type="button"
                onClick={() => setPrintOrientation('portrait')}
                className={`px-2 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                  printOrientation === 'portrait'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
                title="A4 Portrait — 3 tall compact columns per page (like Offer List)"
              >
                Portrait (3 Cols)
              </button>
              <button
                type="button"
                onClick={() => setPrintOrientation('landscape')}
                className={`px-2 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                  printOrientation === 'landscape'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
                title="A4 Landscape — wider 3 columns per page"
              >
                Landscape (3 Cols)
              </button>
            </div>

            <button
              type="button"
              onClick={loadCatalogData}
              disabled={loading}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh Items</span>
            </button>

            <button
              type="button"
              onClick={handleDirectPrint}
              disabled={selectedCompanies.length === 0 || printableItems.length === 0}
              className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <Printer className="w-4 h-4" />
              <span>Print 3-Col Sheet ({printableItems.length} Items)</span>
            </button>
          </div>
        </div>

        {/* Multi-Company Selector, Stock > 0 Toggle, Search, Sort & Selection Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 pt-3 border-t border-slate-800 items-end">
          {/* 1-to-Many Company Picker Dropdown */}
          <div className="lg:col-span-4 relative" ref={companyDropdownRef}>
            <label className="block text-[10px] font-bold uppercase text-slate-400 mb-1 flex items-center justify-between">
              <span className="flex items-center gap-1">
                <Building2 className="w-3 h-3 text-emerald-400" />
                <span>Select Companies ({selectedCompanies.length} / {companiesList.length})</span>
              </span>
              {selectedCompanies.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearCompanies}
                  className="text-[10px] text-rose-400 hover:text-rose-300 font-semibold cursor-pointer"
                >
                  Clear All
                </button>
              )}
            </label>

            <button
              type="button"
              onClick={() => setCompanyDropdownOpen((prev) => !prev)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 hover:border-emerald-500 text-slate-100 text-xs font-semibold flex items-center justify-between gap-2 cursor-pointer"
            >
              <span className="truncate text-left">
                {selectedCompanies.length === 0
                  ? '-- Add 1 to Many Companies --'
                  : selectedCompanies.length === 1
                  ? selectedCompanies[0]
                  : `${selectedCompanies.length} Companies Selected`}
              </span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform ${
                  companyDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {companyDropdownOpen && (
              <div className="absolute left-0 right-0 mt-1 z-40 bg-slate-950 border border-slate-700 rounded-lg shadow-2xl overflow-hidden">
                <div className="p-2 border-b border-slate-800 space-y-1.5">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
                    <input
                      type="text"
                      value={companyFilterText}
                      onChange={(e) => setCompanyFilterText(e.target.value)}
                      placeholder="Search companies..."
                      className="w-full pl-8 pr-2 py-1 rounded bg-slate-900 border border-slate-700 text-xs text-slate-100 focus:outline-hidden focus:border-emerald-500"
                      autoFocus
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <button
                      type="button"
                      onClick={handleSelectAllCompanies}
                      className="text-emerald-400 hover:text-emerald-300 font-bold cursor-pointer"
                    >
                      Select All ({companiesList.length})
                    </button>
                    <button
                      type="button"
                      onClick={handleClearCompanies}
                      className="text-slate-400 hover:text-slate-200 font-semibold cursor-pointer"
                    >
                      Clear Selection
                    </button>
                  </div>
                </div>

                <div className="max-h-60 overflow-y-auto divide-y divide-slate-800/60">
                  {filteredCompanyOptions.length === 0 ? (
                    <div className="p-3 text-center text-xs text-slate-400">
                      No matching companies found.
                    </div>
                  ) : (
                    filteredCompanyOptions.map((company) => {
                      const compKey = company.trim().replace(/\s+/g, ' ').toLowerCase();
                      const isChecked = selectedCompaniesKeySet.has(compKey);
                      const stats = companyStatsMap.get(compKey) || { total: 0, inStock: 0 };
                      return (
                        <button
                          key={company}
                          type="button"
                          onClick={() => handleToggleCompany(company)}
                          className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                            isChecked
                              ? 'bg-emerald-950/60 text-emerald-200 font-semibold'
                              : 'text-slate-200 hover:bg-slate-800'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            {isChecked ? (
                              <CheckSquare className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            ) : (
                              <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                            )}
                            <span className="truncate">{company}</span>
                          </span>
                          <span className="text-[10px] font-mono text-slate-400 shrink-0">
                            {stats.inStock}/{stats.total} in stock
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Search Items */}
          <div className="lg:col-span-3">
            <label className="block text-[10px] font-bold uppercase text-slate-400 mb-1">
              Search / Filter Items
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                disabled={selectedCompanies.length === 0}
                placeholder="Item code, name, or company..."
                className="w-full pl-8 pr-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 text-xs focus:outline-hidden focus:border-emerald-500 disabled:opacity-50"
              />
            </div>
          </div>

          {/* Stock > 0 Filter Toggle */}
          <div className="lg:col-span-2">
            <label className="block text-[10px] font-bold uppercase text-slate-400 mb-1">
              Stock Filter
            </label>
            <button
              type="button"
              onClick={() => setOnlyInStock((prev) => !prev)}
              disabled={selectedCompanies.length === 0}
              className={`w-full px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 transition-colors ${
                onlyInStock
                  ? 'bg-emerald-700 border-emerald-500 text-white'
                  : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
              }`}
              title="Show only items where current stock is greater than 0"
            >
              <PackageCheck className="w-3.5 h-3.5 shrink-0" />
              <span>Stock &gt; 0</span>
              {selectedCompanies.length > 0 && (
                <span className="text-[10px] opacity-80">({inStockCompanyCount})</span>
              )}
            </button>
          </div>

          {/* Sort Code / Name */}
          <div className="lg:col-span-2">
            <label className="block text-[10px] font-bold uppercase text-slate-400 mb-1">
              Sort Order
            </label>
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={() => handleToggleSort('item_code')}
                disabled={selectedCompanies.length === 0}
                className={`px-2 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 ${
                  sortField === 'item_code'
                    ? 'bg-emerald-700 border-emerald-500 text-white'
                    : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <span>Code</span>
                <ArrowUpDown className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => handleToggleSort('item_name')}
                disabled={selectedCompanies.length === 0}
                className={`px-2 py-1.5 rounded-lg border text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 ${
                  sortField === 'item_name'
                    ? 'bg-emerald-700 border-emerald-500 text-white'
                    : 'bg-slate-950 border-slate-700 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <span>Name</span>
                <ArrowUpDown className="w-3 h-3" />
              </button>
            </div>
          </div>

          {/* Select / Deselect All Visible Items */}
          <div className="lg:col-span-1">
            <button
              type="button"
              onClick={handleToggleSelectAllVisible}
              disabled={selectedCompanies.length === 0 || filteredAndSortedItems.length === 0}
              className="w-full px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[11px] font-bold text-slate-100 flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
              title={allVisibleSelected ? 'Deselect all visible items' : 'Select all visible items'}
            >
              {allVisibleSelected ? (
                <>
                  <CheckSquare className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate">None</span>
                </>
              ) : (
                <>
                  <Square className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">All</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Column Visibility Controls & Quick Presets */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-bold uppercase text-slate-400">Print Fields:</span>
            <label className="inline-flex items-center gap-1 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={fieldsConfig.showSerial}
                onChange={(e) =>
                  updateFieldsConfig((prev) => ({ ...prev, showSerial: e.target.checked }))
                }
                className="accent-emerald-500 cursor-pointer"
              />
              <span>#</span>
            </label>
            <label className="inline-flex items-center gap-1 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={fieldsConfig.showCode}
                onChange={(e) =>
                  updateFieldsConfig((prev) => ({ ...prev, showCode: e.target.checked }))
                }
                className="accent-emerald-500 cursor-pointer"
              />
              <span>Code</span>
            </label>
            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-emerald-300 font-bold text-[10px]">
              Item
            </span>
            <label className="inline-flex items-center gap-1 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={fieldsConfig.showPrice}
                onChange={(e) =>
                  updateFieldsConfig((prev) => ({ ...prev, showPrice: e.target.checked }))
                }
                className="accent-emerald-500 cursor-pointer"
              />
              <span>S.Price</span>
            </label>
            <label className="inline-flex items-center gap-1 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={fieldsConfig.showOffer}
                onChange={(e) =>
                  updateFieldsConfig((prev) => ({ ...prev, showOffer: e.target.checked }))
                }
                className="accent-emerald-500 cursor-pointer"
              />
              <span>Offer</span>
            </label>
            <label className="inline-flex items-center gap-1 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={fieldsConfig.showRemarks}
                onChange={(e) =>
                  updateFieldsConfig((prev) => ({ ...prev, showRemarks: e.target.checked }))
                }
                className="accent-emerald-500 cursor-pointer"
              />
              <span>Remarks</span>
            </label>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => updateFieldsConfig(() => DEFAULT_FIELDS_CONFIG)}
              className={`px-2 py-0.5 rounded border text-[10px] font-bold cursor-pointer ${
                !fieldsConfig.showSerial &&
                !fieldsConfig.showCode &&
                !fieldsConfig.showPrice &&
                fieldsConfig.showOffer &&
                fieldsConfig.showRemarks
                  ? 'bg-emerald-700 border-emerald-500 text-white'
                  : 'bg-slate-800 border-slate-700 text-slate-300 hover:text-white'
              }`}
            >
              Offer List (Item, Offer, Remarks)
            </button>
            <button
              type="button"
              onClick={() =>
                updateFieldsConfig(() => ({
                  showSerial: true,
                  showCode: true,
                  showPrice: true,
                  showOffer: true,
                  showRemarks: true,
                }))
              }
              className={`px-2 py-0.5 rounded border text-[10px] font-bold cursor-pointer ${
                fieldsConfig.showSerial &&
                fieldsConfig.showCode &&
                fieldsConfig.showPrice &&
                fieldsConfig.showOffer &&
                fieldsConfig.showRemarks
                  ? 'bg-emerald-700 border-emerald-500 text-white'
                  : 'bg-slate-800 border-slate-700 text-slate-300 hover:text-white'
              }`}
            >
              Full (#, Code, Item, S.Price, Offer, Remarks)
            </button>
          </div>
        </div>

        {/* Selected Companies Chips Bar */}
        {selectedCompanies.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-800/80">
            <span className="text-[10px] font-bold uppercase text-slate-400 mr-1">
              Selected ({selectedCompanies.length}):
            </span>
            {selectedCompanies.map((company) => (
              <span
                key={company}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950 border border-emerald-700/70 text-emerald-200 text-[11px] font-semibold"
              >
                <span>{company}</span>
                <button
                  type="button"
                  onClick={() => handleToggleCompany(company)}
                  className="text-emerald-400 hover:text-white cursor-pointer"
                  title={`Remove ${company}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Empty State vs Printable 3-Column A4 Preview Sheet */}
      {selectedCompanies.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-10 text-center space-y-2 shadow-2xs">
          <Building2 className="w-10 h-10 text-slate-300 mx-auto" />
          <h3 className="text-sm font-bold text-slate-800">Select 1 or More Companies to Load Offer / Order List</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Add one or many companies from the selector above, optionally filter to items with Stock &gt; 0, and print a clean 3-column A4 Offer List grouped by company.
          </p>
        </div>
      ) : (
        <div className="bg-white text-black rounded-xl border border-slate-300 shadow-sm p-3 sm:p-4 w-full">
          {/* Top Document Header matching Reference Offer List */}
          <div className="flex items-start justify-between gap-4 pb-2 mb-2">
            <div>
              <h1 className="text-sm sm:text-base font-extrabold uppercase tracking-wide text-black leading-tight">
                {storeTitle}
              </h1>
              <div className="text-lg sm:text-xl font-black uppercase tracking-tight text-black leading-tight">
                OFFER LIST
              </div>
              <div className="text-[10px] font-bold text-slate-800 mt-0.5">
                List Date: {formatAppDate(printDate)}
                {onlyInStock ? ' • Stock > 0' : ''}
                {selectedCompanies.length <= 3
                  ? ` • ${companiesHeadingLabel}`
                  : ` • ${selectedCompanies.length} Companies`}
              </div>
            </div>
            <div className="text-[10px] font-semibold text-slate-700 whitespace-nowrap shrink-0">
              Page# 1 of {Math.max(1, printablePages.length)}, Dated: {formatAppDate(printDate)}
            </div>
          </div>

          {/* Selection Status Summary Bar (Non-print) */}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 print:hidden">
            <span>
              Showing <strong>{filteredAndSortedItems.length}</strong> item(s) across{' '}
              <strong>{selectedCompanies.length}</strong>{' '}
              {selectedCompanies.length === 1 ? 'company' : 'companies'}
              {onlyInStock ? ' (Stock > 0)' : ''} &bull;{' '}
              <strong className="text-emerald-700">{printableItems.length}</strong> selected for print
              {' '}({Math.max(1, printablePages.length)} A4 {printOrientation} page
              {printablePages.length > 1 ? 's' : ''}, 3 columns/page)
            </span>
            <span className="text-slate-400">
              Click any item row to exclude/include from print. Remarks column stays blank for pen entry.
            </span>
          </div>

          {filteredAndSortedItems.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500 border border-slate-300 rounded">
              No items found for <strong>{companiesHeadingLabel}</strong>
              {onlyInStock ? ' with stock greater than 0' : ''}
              {searchQuery ? ` matching "${searchQuery}"` : ''}.
            </div>
          ) : (
            /* 3-Column Grouped Offer List Preview */
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-3 items-start">
              {previewColumnSlices.map((colEntries, colIndex) => (
                <div key={colIndex} className="overflow-x-auto">
                  <table className="w-full border-collapse table-fixed text-[10px] text-black">
                    <thead>
                      <tr className="bg-white text-black uppercase text-[9.5px] font-extrabold">
                        <th className="py-1 px-1 border border-slate-400 text-center w-6 print:hidden">
                          {colIndex === 0 && (
                            <button
                              type="button"
                              onClick={handleToggleSelectAllVisible}
                              className="cursor-pointer inline-flex items-center justify-center"
                              title={allVisibleSelected ? 'Deselect all visible' : 'Select all visible'}
                            >
                              {allVisibleSelected ? (
                                <CheckSquare className="w-3 h-3 text-emerald-600" />
                              ) : (
                                <Square className="w-3 h-3 text-slate-400" />
                              )}
                            </button>
                          )}
                        </th>
                        {fieldsConfig.showSerial && (
                          <th className="py-1 px-1 border border-slate-400 text-center w-7">#</th>
                        )}
                        {fieldsConfig.showCode && (
                          <th
                            onClick={() => handleToggleSort('item_code')}
                            className="py-1 px-1 border border-slate-400 text-center w-14 cursor-pointer hover:bg-slate-50"
                          >
                            CODE
                          </th>
                        )}
                        <th
                          onClick={() => handleToggleSort('item_name')}
                          className="py-1 px-1.5 border border-slate-400 text-center cursor-pointer hover:bg-slate-50"
                        >
                          ITEM
                        </th>
                        {fieldsConfig.showPrice && (
                          <th className="py-1 px-1 border border-slate-400 text-center w-12">
                            S.PRICE
                          </th>
                        )}
                        {fieldsConfig.showOffer && (
                          <th className="py-1 px-1 border border-slate-400 text-center w-16">
                            OFFER
                          </th>
                        )}
                        {fieldsConfig.showRemarks && (
                          <th className="py-1 px-1 border border-slate-400 text-center w-16">
                            REMARKS
                          </th>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {colEntries.length === 0 ? (
                        <tr>
                          <td colSpan={activeColCount + 1} className="py-3 text-center text-slate-400 border border-slate-300">
                            —
                          </td>
                        </tr>
                      ) : (
                        colEntries.map((entry, entryIdx) => {
                          if (entry.type === 'company') {
                            return (
                              <tr key={`comp-${colIndex}-${entry.companyName}-${entryIdx}`}>
                                <td
                                  colSpan={activeColCount + 1}
                                  className="py-0.5 px-1.5 border border-slate-400 text-center font-extrabold text-[10px] uppercase bg-white text-black"
                                >
                                  {entry.companyName} ({entry.count})
                                </td>
                              </tr>
                            );
                          }

                          const { item, serial } = entry;
                          const isChecked = selectedItemIds.has(item.id);
                          return (
                            <tr
                              key={item.id}
                              onClick={() => handleToggleItem(item.id)}
                              className={`cursor-pointer transition-colors ${
                                isChecked
                                  ? 'bg-white hover:bg-emerald-50/40'
                                  : 'bg-slate-100/80 text-slate-400 opacity-60 print:hidden'
                              }`}
                            >
                              <td className="py-0.5 px-1 border border-slate-300 text-center print:hidden">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => handleToggleItem(item.id)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-3 h-3 accent-emerald-600 cursor-pointer"
                                />
                              </td>
                              {fieldsConfig.showSerial && (
                                <td className="py-0.5 px-1 border border-slate-300 text-center font-mono font-bold text-slate-600">
                                  {serial}
                                </td>
                              )}
                              {fieldsConfig.showCode && (
                                <td
                                  className="py-0.5 px-1 border border-slate-300 font-mono truncate"
                                  title={item.item_code}
                                >
                                  {item.item_code}
                                </td>
                              )}
                              <td
                                className="py-0.5 px-1.5 border border-slate-300 font-medium uppercase truncate"
                                title={item.item_name}
                              >
                                {item.item_name}
                              </td>
                              {fieldsConfig.showPrice && (
                                <td className="py-0.5 px-1 border border-slate-300 text-right font-mono">
                                  {item.price > 0 ? Math.round(item.price) : ''}
                                </td>
                              )}
                              {fieldsConfig.showOffer && (
                                <td
                                  className="py-0.5 px-1 border border-slate-300 truncate"
                                  title={item.offerText || 'TP'}
                                >
                                  {item.offerText || 'TP'}
                                </td>
                              )}
                              {fieldsConfig.showRemarks && (
                                <td className="py-0.5 px-1 border border-slate-300 bg-white" />
                              )}
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
