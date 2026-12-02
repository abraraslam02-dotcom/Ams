import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  AlertTriangle,
  Search,
  Download,
  RefreshCw,
  CheckCircle2,
  Printer,
  Calendar,
  Save,
  FileSpreadsheet,
  FileText,
  Layers,
  CheckSquare,
  Square,
  History,
  Trash2,
  Eye,
  ShieldCheck,
  Building2,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import { api } from '../../services/api';
import { LowStockItem } from '../../types/inventory';
import { formatPKR, formatAppDate, getPakistanDateISO } from '../../utils/formatters';
import { PrintDocumentHeader } from '../common/PrintDocumentHeader';
import { printReportDocument } from '../../utils/printEngine';
import { WhatsAppSendButton } from '../common/WhatsAppSendButton';
import { ReportZoomWrapper } from '../common/PreviewZoomControls';

export interface InventoryDemand45Row {
  s_no: number;
  item_id: number;
  item_code: string;
  item_name: string;
  generic_name?: string;
  company_name: string;
  category: string;
  packing: string;
  units_per_pack: number;
  current_stock: number;
  gift_stock_packs?: number;
  total_sold_packs_period: number;
  history_days: number;
  average_daily_sales: number;
  demand_45_days: number;
  minimum_stock: number;
  reorder_level: number;
  safety_stock: number;
  incoming_stock: number;
  suggested_purchase_quantity: number;
  final_demand_quantity: number;
  supplier_account_id: number | null;
  supplier_name: string;
  unit_cost: number;
  estimated_cost: number;
}

export const LowStockView: React.FC = () => {
  const [activeMode, setActiveMode] = useState<'demand-45-days' | 'demand-history' | 'low-stock'>(
    'demand-45-days'
  );

  // =========================================================================
  // 45-DAY INVENTORY DEMAND STATE
  // =========================================================================
  const [demandRows, setDemandRows] = useState<InventoryDemand45Row[]>([]);
  const [demandLoading, setDemandLoading] = useState<boolean>(true);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const demandPrintRef = useRef<HTMLDivElement>(null);

  // Filters
  const [demandSearch, setDemandSearch] = useState<string>('');
  const [supplierFilter, setSupplierFilter] = useState<string>('ALL');
  const [companyFilter45, setCompanyFilter45] = useState<string>('ALL');
  const [categoryFilter45, setCategoryFilter45] = useState<string>('ALL');
  const [onlyNeededFilter, setOnlyNeededFilter] = useState<boolean>(false);
  const [supplierWiseGrouping, setSupplierWiseGrouping] = useState<boolean>(false);
  const [showSelectedOnly, setShowSelectedOnly] = useState<boolean>(false);

  // Filter options
  const [supplierOptions, setSupplierOptions] = useState<
    Array<{ id: number; account_code: string; account_name: string }>
  >([]);
  const [companyOptions, setCompanyOptions] = useState<string[]>([]);
  const [categoryOptions, setCategoryOptions] = useState<string[]>([]);

  // Selection & manual overrides
  const [selectedItemIds, setSelectedItemIds] = useState<Set<number>>(new Set());
  const [finalQtyOverrides, setFinalQtyOverrides] = useState<Record<number, number>>({});
  const [supplierOverrides, setSupplierOverrides] = useState<Record<number, string>>({});

  // Demand Metadata for Saving
  const [demandDate, setDemandDate] = useState<string>(getPakistanDateISO());
  const [demandNumber, setDemandNumber] = useState<string>('');
  const [demandStatus, setDemandStatus] = useState<'Pending' | 'Approved'>('Pending');
  const [demandNotes, setDemandNotes] = useState<string>('');
  const [editingDemandId, setEditingDemandId] = useState<number | null>(null);
  const [savingDemand, setSavingDemand] = useState<boolean>(false);

  // Demand History State
  const [savedDemands, setSavedDemands] = useState<Array<Record<string, any>>>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);

  // =========================================================================
  // EXISTING LOW STOCK REORDER STATE (PRESERVED)
  // =========================================================================
  const [lowStockData, setLowStockData] = useState<LowStockItem[]>([]);
  const [lowStockLoading, setLowStockLoading] = useState<boolean>(false);
  const [lowStockError, setLowStockError] = useState<string | null>(null);
  const lowStockPrintRef = useRef<HTMLDivElement>(null);
  const [lowStockSearch, setLowStockSearch] = useState<string>('');
  const [lowStockCompany, setLowStockCompany] = useState<string>('ALL');
  const [lowStockSummary, setLowStockSummary] = useState({
    out_of_stock_count: 0,
    low_stock_count: 0,
    total_reorder_cost_estimate: 0,
  });

  useEffect(() => {
    if (!banner || banner.type !== 'success') return;
    const t = setTimeout(() => setBanner(null), 4000);
    return () => clearTimeout(t);
  }, [banner]);

  const fetchDemand45Days = useCallback(async () => {
    setDemandLoading(true);
    try {
      const res = await api.getInventoryDemand45Days({
        search: demandSearch.trim() || undefined,
        company: companyFilter45 !== 'ALL' ? companyFilter45 : undefined,
        category: categoryFilter45 !== 'ALL' ? categoryFilter45 : undefined,
        supplier_account_id: supplierFilter !== 'ALL' ? supplierFilter : undefined,
        only_needed: onlyNeededFilter,
      });
      if (res?.success) {
        const list: InventoryDemand45Row[] = res.data || [];
        setDemandRows(list);
        if (res.filters) {
          if (Array.isArray(res.filters.suppliers)) setSupplierOptions(res.filters.suppliers);
          if (Array.isArray(res.filters.companies)) setCompanyOptions(res.filters.companies);
          if (Array.isArray(res.filters.categories)) setCategoryOptions(res.filters.categories);
        }
        // Default select items with suggested purchase quantity > 0 if selection is empty
        setSelectedItemIds((prev) => {
          if (prev.size > 0) return prev;
          const autoSelected = new Set<number>();
          list.forEach((r) => {
            if (r.suggested_purchase_quantity > 0) {
              autoSelected.add(r.item_id);
            }
          });
          if (autoSelected.size === 0) {
            list.forEach((r) => autoSelected.add(r.item_id));
          }
          return autoSelected;
        });
      }
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to calculate 45-Day Inventory Demand',
      });
    } finally {
      setDemandLoading(false);
    }
  }, [demandSearch, companyFilter45, categoryFilter45, supplierFilter, onlyNeededFilter]);

  const fetchSavedDemands = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await api.getInventoryDemands();
      if (res?.success) {
        setSavedDemands(res.demands || []);
      }
    } catch {
      // ignore
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const fetchLowStock = useCallback(async () => {
    setLowStockLoading(true);
    setLowStockError(null);
    try {
      const res = await api.getLowStock({
        search: lowStockSearch.trim() || undefined,
        company: lowStockCompany !== 'ALL' ? lowStockCompany : undefined,
      });
      setLowStockData(res.data);
      setLowStockSummary(res.summary);
    } catch (err: unknown) {
      setLowStockError(err instanceof Error ? err.message : 'Failed to fetch low stock list');
    } finally {
      setLowStockLoading(false);
    }
  }, [lowStockSearch, lowStockCompany]);

  useEffect(() => {
    fetchDemand45Days();
    fetchSavedDemands();
  }, [fetchDemand45Days, fetchSavedDemands]);

  useEffect(() => {
    if (activeMode === 'low-stock') {
      fetchLowStock();
    } else if (activeMode === 'demand-history') {
      fetchSavedDemands();
    }
  }, [activeMode, fetchLowStock, fetchSavedDemands]);

  // Merged rows with user manual adjustments
  const displayDemandRows = useMemo(() => {
    let rows = demandRows.map((r) => {
      const finalQty =
        finalQtyOverrides[r.item_id] !== undefined
          ? finalQtyOverrides[r.item_id]
          : r.final_demand_quantity;
      const supplierName =
        supplierOverrides[r.item_id] !== undefined
          ? supplierOverrides[r.item_id]
          : r.supplier_name;
      return {
        ...r,
        final_demand_quantity: finalQty,
        supplier_name: supplierName,
        estimated_cost: Number((finalQty * (r.unit_cost || 0)).toFixed(2)),
      };
    });

    if (showSelectedOnly) {
      rows = rows.filter((r) => selectedItemIds.has(r.item_id));
    }

    return rows.map((r, idx) => ({ ...r, s_no: idx + 1 }));
  }, [demandRows, finalQtyOverrides, supplierOverrides, showSelectedOnly, selectedItemIds]);

  // Supplier-wise grouped map
  const supplierWiseGroups = useMemo(() => {
    const map = new Map<string, InventoryDemand45Row[]>();
    for (const r of displayDemandRows) {
      const supKey = r.supplier_name || 'General Supplier';
      const list = map.get(supKey) || [];
      list.push(r);
      map.set(supKey, list);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [displayDemandRows]);

  const demandTotals = useMemo(() => {
    const activeSet =
      selectedItemIds.size > 0
        ? displayDemandRows.filter((r) => selectedItemIds.has(r.item_id))
        : displayDemandRows;
    return {
      totalItems: displayDemandRows.length,
      selectedCount: activeSet.length,
      totalCurrentStock: activeSet.reduce((s, r) => s + r.current_stock, 0),
      total45DayDemand: activeSet.reduce((s, r) => s + r.demand_45_days, 0),
      totalSafetyStock: activeSet.reduce((s, r) => s + r.safety_stock, 0),
      totalIncomingStock: activeSet.reduce((s, r) => s + r.incoming_stock, 0),
      totalSuggestedQty: activeSet.reduce((s, r) => s + r.suggested_purchase_quantity, 0),
      totalFinalDemandQty: activeSet.reduce((s, r) => s + r.final_demand_quantity, 0),
      totalEstimatedCost: activeSet.reduce((s, r) => s + r.estimated_cost, 0),
    };
  }, [displayDemandRows, selectedItemIds]);

  const handleToggleSelectAll = () => {
    if (selectedItemIds.size === displayDemandRows.length && displayDemandRows.length > 0) {
      setSelectedItemIds(new Set());
    } else {
      setSelectedItemIds(new Set(displayDemandRows.map((r) => r.item_id)));
    }
  };

  const handleToggleRow = (itemId: number) => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const handleSaveDemandRecord = async (statusOverride?: 'Pending' | 'Approved') => {
    const itemsToSave = displayDemandRows.filter((r) =>
      selectedItemIds.size > 0 ? selectedItemIds.has(r.item_id) : true
    );
    if (itemsToSave.length === 0) {
      setBanner({
        type: 'error',
        message: 'Please select at least one item to save in the 45-Day Inventory Demand record.',
      });
      return;
    }

    const chosenSupplierObj = supplierOptions.find(
      (s) => String(s.id) === String(supplierFilter)
    );
    const nextStatus = statusOverride || demandStatus;

    setSavingDemand(true);
    try {
      const res = await api.saveInventoryDemand(
        {
          demand_number: demandNumber.trim() || undefined,
          demand_date: demandDate || getPakistanDateISO(),
          history_days: 45,
          supplier_account_id:
            supplierFilter !== 'ALL' && !Number.isNaN(Number(supplierFilter))
              ? Number(supplierFilter)
              : null,
          supplier_name: chosenSupplierObj?.account_name || 'All Suppliers',
          company_name: companyFilter45 !== 'ALL' ? companyFilter45 : 'All Companies',
          category: categoryFilter45 !== 'ALL' ? categoryFilter45 : 'All Categories',
          status: nextStatus,
          notes: demandNotes.trim(),
          items: itemsToSave,
        },
        editingDemandId
      );

      if (!res?.success) throw new Error(res?.error || 'Failed to save inventory demand');
      if (res.demand_number) setDemandNumber(res.demand_number);
      setDemandStatus(nextStatus);
      setBanner({
        type: 'success',
        message:
          res.message ||
          `45-Day Inventory Demand (${res.demand_number}) saved (${nextStatus}). Does NOT alter stock or create purchase invoices.`,
      });
      await fetchSavedDemands();
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Error saving demand record',
      });
    } finally {
      setSavingDemand(false);
    }
  };

  const handleApproveSavedDemand = async (id: number, currentStatus: string) => {
    const nextStatus = currentStatus === 'Approved' ? 'Pending' : 'Approved';
    try {
      const res = await api.approveInventoryDemand(id, nextStatus);
      if (res?.success) {
        setBanner({
          type: 'success',
          message: `Demand status updated to ${nextStatus}.`,
        });
        await fetchSavedDemands();
      }
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to update approval status',
      });
    }
  };

  const handleDeleteSavedDemand = async (id: number) => {
    try {
      const res = await api.deleteInventoryDemand(id);
      if (res?.success) {
        setBanner({ type: 'success', message: 'Saved demand record deleted.' });
        await fetchSavedDemands();
      }
    } catch {
      // ignore
    }
  };

  const handleLoadSavedDemandIntoEditor = (dem: Record<string, any>) => {
    setEditingDemandId(Number(dem.id));
    setDemandNumber(dem.demand_number || '');
    setDemandDate(dem.demand_date || getPakistanDateISO());
    setDemandStatus(dem.status === 'Approved' ? 'Approved' : 'Pending');
    setDemandNotes(dem.notes || '');
    const items: InventoryDemand45Row[] = Array.isArray(dem.items) ? dem.items : [];
    if (items.length > 0) {
      const overrides: Record<number, number> = {};
      const supOver: Record<number, string> = {};
      const selSet = new Set<number>();
      items.forEach((it) => {
        const id = Number(it.item_id);
        selSet.add(id);
        overrides[id] = Number(it.final_demand_quantity ?? it.suggested_purchase_quantity ?? 0);
        if (it.supplier_name) supOver[id] = it.supplier_name;
      });
      setFinalQtyOverrides(overrides);
      setSupplierOverrides(supOver);
      setSelectedItemIds(selSet);
    }
    setActiveMode('demand-45-days');
    setBanner({
      type: 'success',
      message: `Loaded Demand ${dem.demand_number} (${ formatAppDate(dem.demand_date) }) into 45-Day Demand workspace.`,
    });
  };

  const exportDemand45ToExcel = () => {
    const rowsToExport = displayDemandRows.filter((r) =>
      selectedItemIds.size > 0 ? selectedItemIds.has(r.item_id) : true
    );
    const sheetData = rowsToExport.map((item, idx) => ({
      'S#': idx + 1,
      'Item Code': item.item_code,
      'Item Name': item.item_name,
      'Current Stock': item.current_stock,
      'Average Daily Sales': item.average_daily_sales,
      '45-Day Demand': item.demand_45_days,
      'Safety Stock': item.safety_stock,
      'Incoming Stock': item.incoming_stock,
      'Suggested Purchase Quantity': item.suggested_purchase_quantity,
      'Final Demand Quantity': item.final_demand_quantity,
      Supplier: item.supplier_name,
    }));

    const worksheet = XLSX.utils.json_to_sheet(sheetData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, '45-Day Inventory Demand');
    XLSX.writeFile(
      workbook,
      `AMS_45_Day_Inventory_Demand_${demandNumber || demandDate || getPakistanDateISO()}.xlsx`
    );
  };

  const exportDemand45ToPDF = () => {
    const rowsToExport = displayDemandRows.filter((r) =>
      selectedItemIds.size > 0 ? selectedItemIds.has(r.item_id) : true
    );
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const cols = [
      { header: 'S#', width: 10 },
      { header: 'Item Code', width: 22 },
      { header: 'Item Name', width: 65 },
      { header: 'Cur Stock', width: 19 },
      { header: 'Avg/Day', width: 18 },
      { header: '45D Demand', width: 21 },
      { header: 'Safety Stk', width: 19 },
      { header: 'Incoming', width: 18 },
      { header: 'Suggested', width: 20 },
      { header: 'Final Qty', width: 20 },
      { header: 'Supplier', width: 37 },
    ];

    const drawHeader = (pageNum: number) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(15, 23, 42);
      doc.text('ABRAR MEDICAL STORE - 45-DAY INVENTORY DEMAND REPORT', 14, 13);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.text(
        `Ref #: ${demandNumber || 'DRAFT'} | Date: ${formatAppDate(demandDate)} | Status: ${demandStatus} | Items: ${rowsToExport.length} | Page ${pageNum}`,
        14,
        19
      );

      let x = 14;
      const y = 23;
      doc.setFillColor(15, 23, 42);
      doc.rect(14, y, 269, 7, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(255, 255, 255);
      cols.forEach((col) => {
        doc.text(col.header, x + 1.5, y + 4.8);
        x += col.width;
      });
      doc.setTextColor(15, 23, 42);
      return y + 7;
    };

    let pageNum = 1;
    let curY = drawHeader(pageNum);
    const rowHeight = 6.5;

    rowsToExport.forEach((r, idx) => {
      if (curY + rowHeight > 195) {
        doc.addPage();
        pageNum += 1;
        curY = drawHeader(pageNum);
      }
      if (idx % 2 === 1) {
        doc.setFillColor(248, 250, 252);
        doc.rect(14, curY, 269, rowHeight, 'F');
      }
      doc.setDrawColor(226, 232, 240);
      doc.line(14, curY + rowHeight, 283, curY + rowHeight);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      const cellValues = [
        String(idx + 1),
        String(r.item_code || '-').slice(0, 12),
        String(r.item_name || '-').slice(0, 38),
        String(r.current_stock ?? 0),
        String(r.average_daily_sales ?? 0),
        String(r.demand_45_days ?? 0),
        String(r.safety_stock ?? 0),
        String(r.incoming_stock ?? 0),
        String(r.suggested_purchase_quantity ?? 0),
        String(r.final_demand_quantity ?? 0),
        String(r.supplier_name || '-').slice(0, 20),
      ];

      let x = 14;
      cellValues.forEach((val, cIdx) => {
        if (cIdx === 9) {
          doc.setFont('helvetica', 'bold');
        } else {
          doc.setFont('helvetica', 'normal');
        }
        doc.text(val, x + 1.5, curY + 4.5);
        x += cols[cIdx].width;
      });
      curY += rowHeight;
    });

    doc.save(
      `AMS_45_Day_Inventory_Demand_${demandNumber || demandDate || getPakistanDateISO()}.pdf`
    );
  };

  const lowStockCompanies = useMemo(() => {
    return Array.from(new Set(lowStockData.map((i) => i.company_name).filter(Boolean)));
  }, [lowStockData]);

  const exportLowStockToExcel = () => {
    const rows = lowStockData.map((item, idx) => ({
      'Sr #': idx + 1,
      'Item Code': item.item_code,
      'Item Name': item.item_name,
      Generic: item.generic_name || '',
      Company: item.company_name,
      Category: item.category,
      Packing: item.packing,
      'Min Stock Level': item.min_stock_level,
      'Reorder Level': item.reorder_level,
      'Current Packs (Full Pack Eq.)': Number(
        ((item.total_current_units || 0) / Math.max(1, item.units_per_pack || 1)).toFixed(2)
      ),
      'Stock Deficit (Packs)': item.deficit_packs,
      'Suggested Order Qty (Packs)': item.suggested_order_packs,
      'Last Purchase Rate (Rs)': item.last_purchase_rate,
      'Estimated Reorder Cost (Rs)': item.estimated_reorder_cost,
      Status: item.status,
    }));

    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Reorder & Low Stock');
    XLSX.writeFile(workbook, `AMS_Low_Stock_Reorder_${getPakistanDateISO()}.xlsx`);
  };

  return (
    <div className="space-y-3 font-sans">
      {/* Top Mode Switcher Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-lg p-2 flex flex-wrap items-center justify-between gap-2 print:hidden">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setActiveMode('demand-45-days')}
            className={`px-3.5 py-1.5 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
              activeMode === 'demand-45-days'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Calendar className="w-3.5 h-3.5" />
            <span>Inventory Demand – 45 Days</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveMode('demand-history')}
            className={`px-3.5 py-1.5 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
              activeMode === 'demand-history'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Saved Demand History & Approvals ({savedDemands.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveMode('low-stock')}
            className={`px-3.5 py-1.5 rounded text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
              activeMode === 'low-stock'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
            <span>Low Stock Alert Sheet</span>
          </button>
        </div>

        <div className="text-[11px] text-slate-400 font-mono">
          Formula: 45-Day Demand = Avg Daily Sales × 45 | Suggested Qty = 45-Day Demand + Safety Stock - Available - Incoming
        </div>
      </div>

      {banner && (
        <div
          className={`p-3 rounded-lg border text-xs flex items-center justify-between print:hidden ${
            banner.type === 'success'
              ? 'bg-emerald-950/60 border-emerald-700 text-emerald-200'
              : 'bg-rose-950/60 border-rose-700 text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <span className="font-semibold">{banner.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-xs font-bold px-2 hover:opacity-75 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODE 1: INVENTORY DEMAND – 45 DAYS                                  */}
      {/* =================================================================== */}
      {activeMode === 'demand-45-days' && (
        <>
          {/* Summary KPI Banner */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 bg-slate-900 border border-slate-800 rounded-lg p-3 text-xs shadow-xs print:hidden">
            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-slate-400">
                Selected / Total Items
              </div>
              <div className="text-lg font-black text-white font-mono mt-0.5">
                {demandTotals.selectedCount} / {demandTotals.totalItems}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Items in demand calculation</div>
            </div>

            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-sky-400">
                Current Available Stock
              </div>
              <div className="text-lg font-black text-sky-300 font-mono mt-0.5">
                {demandTotals.totalCurrentStock} Packs
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                Incoming Pending PO: {demandTotals.totalIncomingStock}
              </div>
            </div>

            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-amber-400">
                Projected 45-Day Demand
              </div>
              <div className="text-lg font-black text-amber-300 font-mono mt-0.5">
                {demandTotals.total45DayDemand} Packs
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                Safety Stock: {demandTotals.totalSafetyStock}
              </div>
            </div>

            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-emerald-400">
                Suggested Purchase Qty
              </div>
              <div className="text-lg font-black text-emerald-300 font-mono mt-0.5">
                {demandTotals.totalSuggestedQty} Packs
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Auto-calculated requirement</div>
            </div>

            <div className="bg-emerald-950/40 p-2.5 rounded border border-emerald-700/60">
              <div className="text-[10px] uppercase font-bold text-emerald-300">
                Final Demand Quantity
              </div>
              <div className="text-lg font-black text-emerald-400 font-mono mt-0.5">
                {demandTotals.totalFinalDemandQty} Packs
              </div>
              <div className="text-[10px] text-emerald-300/80 mt-0.5">
                Est. Value: {formatPKR(demandTotals.totalEstimatedCost)}
              </div>
            </div>
          </div>

          {/* Filter & Action Toolbar */}
          <div className="bg-slate-900 border border-slate-800 rounded-lg p-3 space-y-3 shadow-xs print:hidden">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="p-1.5 bg-emerald-500/10 text-emerald-400 rounded border border-emerald-500/20">
                  <Calendar className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
                    <span>45-Day Inventory Demand &amp; Stock Replenishment</span>
                    {demandNumber && (
                      <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono text-xs">
                        {demandNumber} ({demandStatus})
                      </span>
                    )}
                  </h2>
                  <p className="text-[11px] text-slate-400">
                    Generates purchase demand only (does not create purchase invoices or alter inventory stock)
                  </p>
                </div>
              </div>

              {/* Save / Approve / Print / Export Buttons */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleSaveDemandRecord('Pending')}
                  disabled={savingDemand || displayDemandRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white rounded text-xs font-bold cursor-pointer shadow-xs"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{editingDemandId ? 'Update Demand' : 'Save Demand'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSaveDemandRecord('Approved')}
                  disabled={savingDemand || displayDemandRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-700 hover:bg-indigo-600 disabled:opacity-50 text-white rounded text-xs font-bold cursor-pointer shadow-xs"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Approve Demand</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (demandPrintRef.current) {
                      printReportDocument(
                        demandPrintRef.current,
                        `Abrar Medical Store - 45-Day Inventory Demand ${demandNumber || demandDate}`,
                        { orientation: 'landscape', paperSize: 'a4' }
                      );
                    } else {
                      window.print();
                    }
                  }}
                  disabled={displayDemandRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-white rounded text-xs font-semibold cursor-pointer border border-slate-700"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Demand</span>
                </button>

                <button
                  type="button"
                  onClick={exportDemand45ToExcel}
                  disabled={displayDemandRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-700 hover:bg-teal-600 disabled:opacity-50 text-white rounded text-xs font-semibold cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Excel</span>
                </button>

                <button
                  type="button"
                  onClick={exportDemand45ToPDF}
                  disabled={displayDemandRows.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-rose-700 hover:bg-rose-600 disabled:opacity-50 text-white rounded text-xs font-semibold cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>PDF</span>
                </button>

                <button
                  type="button"
                  onClick={fetchDemand45Days}
                  disabled={demandLoading}
                  className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded border border-slate-700 cursor-pointer"
                  title="Recalculate 45-Day Demand"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${demandLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {/* Filter Inputs: Search, Supplier, Company, Category, Date, Ref # */}
            <div className="grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
              <div className="relative sm:col-span-2">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
                <input
                  type="text"
                  value={demandSearch}
                  onChange={(e) => setDemandSearch(e.target.value)}
                  placeholder="Search item code, medicine name, supplier..."
                  className="w-full pl-8 pr-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 placeholder-slate-500 text-xs focus:outline-hidden focus:border-emerald-500"
                />
              </div>

              <div>
                <select
                  value={supplierFilter}
                  onChange={(e) => setSupplierFilter(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs"
                >
                  <option value="ALL">All Suppliers</option>
                  {supplierOptions.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.account_name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <select
                  value={companyFilter45}
                  onChange={(e) => setCompanyFilter45(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs"
                >
                  <option value="ALL">All Companies</option>
                  {companyOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <select
                  value={categoryFilter45}
                  onChange={(e) => setCategoryFilter45(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs"
                >
                  <option value="ALL">All Categories</option>
                  {categoryOptions.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <input
                  type="date"
                  value={demandDate}
                  onChange={(e) => setDemandDate(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs"
                  title="Demand Record Date"
                />
              </div>
            </div>

            {/* Checkboxes & View Options */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800 text-xs text-slate-300">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={onlyNeededFilter}
                    onChange={(e) => setOnlyNeededFilter(e.target.checked)}
                    className="rounded border-slate-600 text-emerald-500"
                  />
                  <span>Show Only Items With Suggested Demand &gt; 0</span>
                </label>

                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showSelectedOnly}
                    onChange={(e) => setShowSelectedOnly(e.target.checked)}
                    className="rounded border-slate-600 text-emerald-500"
                  />
                  <span>Show Selected Items Only ({selectedItemIds.size})</span>
                </label>

                <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-amber-300 font-semibold">
                  <input
                    type="checkbox"
                    checked={supplierWiseGrouping}
                    onChange={(e) => setSupplierWiseGrouping(e.target.checked)}
                    className="rounded border-slate-600 text-amber-500"
                  />
                  <Building2 className="w-3.5 h-3.5" />
                  <span>Supplier-Wise Demand List View</span>
                </label>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={demandNotes}
                  onChange={(e) => setDemandNotes(e.target.value)}
                  placeholder="Optional Demand Reference / Notes..."
                  className="px-2.5 py-1 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs w-64"
                />
                {editingDemandId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingDemandId(null);
                      setDemandNumber('');
                      setDemandStatus('Pending');
                      setFinalQtyOverrides({});
                    }}
                    className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
                  >
                    New Demand
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Printable 45-Day Demand Report Area */}
          <ReportZoomWrapper label="45-Day Inventory Demand Preview Zoom">
            <div ref={demandPrintRef} className="space-y-4">
              <PrintDocumentHeader
                title="45-DAY INVENTORY DEMAND & REPLENISHMENT SHEET"
                subtitle="45-Day Demand = Average Daily Sales × 45 | Suggested Purchase Qty = 45-Day Demand + Safety Stock - Available Stock - Incoming Stock"
                metaFields={[
                  { label: 'Demand Ref #', value: demandNumber || 'NEW DEMAND' },
                  { label: 'Demand Date', value: formatAppDate(demandDate) },
                  { label: 'Approval Status', value: demandStatus },
                  {
                    label: 'Total Final Demand Qty',
                    value: `${demandTotals.totalFinalDemandQty} Packs`,
                  },
                ]}
              />

              {!supplierWiseGrouping ? (
                /* Standard Unified 11-Column Table */
                <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden shadow-xs">
                  <div className="overflow-x-auto">
                    <table className="w-full text-[11px] text-left border-collapse">
                      <thead className="bg-slate-950 text-slate-200 uppercase tracking-wider text-[10px] font-bold border-b border-slate-800">
                        <tr>
                          <th className="px-2 py-2.5 border-r border-slate-850 text-center print:hidden">
                            <button
                              type="button"
                              onClick={handleToggleSelectAll}
                              className="text-emerald-400 hover:text-emerald-300 cursor-pointer"
                              title="Select / Deselect All Items"
                            >
                              {selectedItemIds.size === displayDemandRows.length &&
                              displayDemandRows.length > 0 ? (
                                <CheckSquare className="w-4 h-4 mx-auto" />
                              ) : (
                                <Square className="w-4 h-4 mx-auto" />
                              )}
                            </button>
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-center">
                            S#
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850">
                            Item Code
                          </th>
                          <th className="px-3 py-2.5 border-r border-slate-850 min-w-[180px]">
                            Item Name
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-right">
                            Current Stock
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-right">
                            Average Daily Sales
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-right text-amber-300">
                            45-Day Demand
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-right">
                            Safety Stock
                          </th>
                          <th className="px-2.5 py-2.5 border-r border-slate-850 text-right text-sky-300">
                            Incoming Stock
                          </th>
                          <th className="px-3 py-2.5 border-r border-slate-850 text-right font-black text-emerald-300">
                            Suggested Purchase Quantity
                          </th>
                          <th className="px-3 py-2.5 border-r border-slate-850 text-right font-black text-amber-400">
                            Final Demand Quantity
                          </th>
                          <th className="px-3 py-2.5">Supplier</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/80 font-mono">
                        {demandLoading && displayDemandRows.length === 0 ? (
                          <tr>
                            <td colSpan={12} className="py-10 text-center text-slate-400 font-sans">
                              <RefreshCw className="w-5 h-5 animate-spin mx-auto text-emerald-500 mb-1" />
                              <span>Calculating 45-Day Inventory Demand from historical sales...</span>
                            </td>
                          </tr>
                        ) : displayDemandRows.length === 0 ? (
                          <tr>
                            <td colSpan={12} className="py-8 text-center text-slate-400 font-sans">
                              No items match the selected demand filters.
                            </td>
                          </tr>
                        ) : (
                          displayDemandRows.map((row) => {
                            const isSelected = selectedItemIds.has(row.item_id);
                            return (
                              <tr
                                key={row.item_id}
                                className={`hover:bg-slate-800/60 transition-colors ${
                                  isSelected ? 'bg-slate-900' : 'bg-slate-950/50 opacity-65'
                                }`}
                              >
                                <td className="px-2 py-1.5 text-center border-r border-slate-800/80 print:hidden">
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={() => handleToggleRow(row.item_id)}
                                    className="rounded border-slate-600 text-emerald-500 cursor-pointer"
                                  />
                                </td>
                                <td className="px-2.5 py-1.5 text-center border-r border-slate-800/80 text-slate-400">
                                  {row.s_no}
                                </td>
                                <td className="px-2.5 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-emerald-400 font-bold">
                                  {row.item_code}
                                </td>
                                <td className="px-3 py-1.5 border-r border-slate-800/80 font-sans">
                                  <div className="font-semibold text-white">{row.item_name}</div>
                                  <div className="text-[10px] text-slate-400">
                                    {row.company_name} • {row.category}
                                  </div>
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-200 font-bold">
                                  {row.current_stock}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-300">
                                  {row.average_daily_sales}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-amber-300 font-bold">
                                  {row.demand_45_days}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-300">
                                  {row.safety_stock}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-sky-300">
                                  {row.incoming_stock}
                                </td>
                                <td className="px-3 py-1.5 text-right border-r border-slate-800/80 font-black text-emerald-300">
                                  {row.suggested_purchase_quantity}
                                </td>
                                <td className="px-3 py-1.5 text-right border-r border-slate-800/80">
                                  <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={row.final_demand_quantity}
                                    onChange={(e) => {
                                      const val = Math.max(0, Math.round(Number(e.target.value || 0)));
                                      setFinalQtyOverrides((prev) => ({
                                        ...prev,
                                        [row.item_id]: val,
                                      }));
                                    }}
                                    className="w-20 px-2 py-1 text-right bg-slate-950 border border-amber-500/40 rounded text-amber-300 font-black text-xs focus:outline-hidden focus:border-amber-400 print:border-none print:bg-transparent print:text-black"
                                  />
                                </td>
                                <td className="px-3 py-1.5 font-sans text-slate-200">
                                  <input
                                    type="text"
                                    value={row.supplier_name}
                                    onChange={(e) =>
                                      setSupplierOverrides((prev) => ({
                                        ...prev,
                                        [row.item_id]: e.target.value,
                                      }))
                                    }
                                    className="w-full min-w-[140px] px-2 py-1 bg-slate-950/60 border border-slate-800 rounded text-xs text-slate-200 print:border-none print:bg-transparent print:text-black"
                                  />
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                /* Supplier-Wise Grouped Demand Lists */
                <div className="space-y-4">
                  {supplierWiseGroups.map(([supName, groupRows]) => (
                    <div
                      key={supName}
                      className="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden shadow-xs"
                    >
                      <div className="px-4 py-2.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
                        <div className="font-bold text-xs text-emerald-400 flex items-center gap-2">
                          <Building2 className="w-4 h-4" />
                          <span>SUPPLIER: {supName}</span>
                        </div>
                        <div className="text-xs font-mono text-slate-300">
                          Items: {groupRows.length} | Total Final Demand Qty:{' '}
                          <strong className="text-amber-300">
                            {groupRows.reduce((s, r) => s + r.final_demand_quantity, 0)}
                          </strong>
                        </div>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-[11px] text-left border-collapse">
                          <thead className="bg-slate-950/80 text-slate-300 uppercase text-[10px] font-bold border-b border-slate-800">
                            <tr>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-center">S#</th>
                              <th className="px-2.5 py-2 border-r border-slate-850">Item Code</th>
                              <th className="px-3 py-2 border-r border-slate-850">Item Name</th>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-right">Current Stock</th>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-right">Average Daily Sales</th>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-right">45-Day Demand</th>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-right">Safety Stock</th>
                              <th className="px-2.5 py-2 border-r border-slate-850 text-right">Incoming Stock</th>
                              <th className="px-3 py-2 border-r border-slate-850 text-right">Suggested Purchase Quantity</th>
                              <th className="px-3 py-2 border-r border-slate-850 text-right">Final Demand Quantity</th>
                              <th className="px-3 py-2">Supplier</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/80 font-mono">
                            {groupRows.map((row, idx) => (
                              <tr key={row.item_id} className="hover:bg-slate-800/50">
                                <td className="px-2.5 py-1.5 text-center border-r border-slate-800/80 text-slate-400">
                                  {idx + 1}
                                </td>
                                <td className="px-2.5 py-1.5 border-r border-slate-800/80 text-emerald-400 font-bold">
                                  {row.item_code}
                                </td>
                                <td className="px-3 py-1.5 border-r border-slate-800/80 font-sans text-white font-semibold">
                                  {row.item_name}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-200">
                                  {row.current_stock}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-300">
                                  {row.average_daily_sales}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-amber-300 font-bold">
                                  {row.demand_45_days}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-slate-300">
                                  {row.safety_stock}
                                </td>
                                <td className="px-2.5 py-1.5 text-right border-r border-slate-800/80 text-sky-300">
                                  {row.incoming_stock}
                                </td>
                                <td className="px-3 py-1.5 text-right border-r border-slate-800/80 font-black text-emerald-300">
                                  {row.suggested_purchase_quantity}
                                </td>
                                <td className="px-3 py-1.5 text-right border-r border-slate-800/80 font-black text-amber-300">
                                  {row.final_demand_quantity}
                                </td>
                                <td className="px-3 py-1.5 font-sans text-slate-300">
                                  {row.supplier_name}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </ReportZoomWrapper>
        </>
      )}

      {/* =================================================================== */}
      {/* MODE 2: SAVED DEMAND HISTORY & APPROVALS                            */}
      {/* =================================================================== */}
      {activeMode === 'demand-history' && (
        <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-3 shadow-xs">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-white">
                45-Day Inventory Demand History &amp; Approval Register ({savedDemands.length})
              </h3>
              <p className="text-xs text-slate-400">
                Complete history of saved 45-Day Inventory Demand records with Reference Number, Date, Supplier, and Approval Status
              </p>
            </div>
            <button
              type="button"
              onClick={fetchSavedDemands}
              className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${historyLoading ? 'animate-spin' : ''}`} />
              <span>Refresh History</span>
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="bg-slate-950 text-slate-300 uppercase text-[10px] font-bold border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-3">Reference #</th>
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Supplier / Company</th>
                  <th className="py-2.5 px-3 text-center">Total Items</th>
                  <th className="py-2.5 px-3 text-right">Suggested Qty</th>
                  <th className="py-2.5 px-3 text-right">Final Demand Qty</th>
                  <th className="py-2.5 px-3 text-right">Est. Cost</th>
                  <th className="py-2.5 px-3 text-center">Approval Status</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800 font-mono">
                {savedDemands.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-slate-400 font-sans">
                      No saved 45-Day Demand records yet. Click &ldquo;Save Demand&rdquo; in the 45-Day Demand tab to save a record.
                    </td>
                  </tr>
                ) : (
                  savedDemands.map((d) => {
                    const isApproved = d.status === 'Approved';
                    return (
                      <tr key={d.id} className="hover:bg-slate-800/60">
                        <td className="py-2.5 px-3 font-bold text-emerald-400">
                          {d.demand_number}
                        </td>
                        <td className="py-2.5 px-3 text-slate-300">
                          {formatAppDate(d.demand_date)}
                        </td>
                        <td className="py-2.5 px-3 font-sans text-slate-200">
                          <div className="font-semibold">{d.supplier_name || 'All Suppliers'}</div>
                          <div className="text-[10px] text-slate-400">
                            {d.company_name || 'All Companies'} • {d.category || 'All Categories'}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-center text-slate-200">
                          {d.total_items}
                        </td>
                        <td className="py-2.5 px-3 text-right text-emerald-300">
                          {d.total_suggested_qty}
                        </td>
                        <td className="py-2.5 px-3 text-right font-black text-amber-300">
                          {d.total_final_demand_qty}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-200">
                          {formatPKR(Number(d.estimated_total_cost || 0))}
                        </td>
                        <td className="py-2.5 px-3 text-center font-sans">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              isApproved
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                            }`}
                          >
                            {d.status || 'Pending'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right space-x-1.5 font-sans whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleLoadSavedDemandIntoEditor(d)}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            <span>Open / Print</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleApproveSavedDemand(Number(d.id), d.status)}
                            className={`px-2.5 py-1 rounded text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer ${
                              isApproved
                                ? 'bg-amber-600/20 text-amber-300 hover:bg-amber-600/30'
                                : 'bg-emerald-600 text-white hover:bg-emerald-500'
                            }`}
                          >
                            <ShieldCheck className="w-3 h-3" />
                            <span>{isApproved ? 'Set Pending' : 'Approve'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteSavedDemand(Number(d.id))}
                            className="p-1 rounded bg-rose-950/60 hover:bg-rose-900 text-rose-300 cursor-pointer"
                            title="Delete Demand Record"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODE 3: EXISTING LOW STOCK & REORDER SHEET (PRESERVED)              */}
      {/* =================================================================== */}
      {activeMode === 'low-stock' && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-900 border border-slate-800 rounded-lg p-3 text-xs shadow-xs">
            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-rose-400">
                Completely Out of Stock
              </div>
              <div className="text-xl font-black text-rose-400 font-mono mt-0.5">
                {lowStockSummary.out_of_stock_count} Items
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Zero pack balance in warehouse</div>
            </div>
            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-amber-400">
                Below Reorder Level
              </div>
              <div className="text-xl font-black text-amber-300 font-mono mt-0.5">
                {lowStockSummary.low_stock_count} Items
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                Available stock &le; safety threshold
              </div>
            </div>
            <div className="bg-slate-800/80 p-2.5 rounded border border-slate-700/60">
              <div className="text-[10px] uppercase font-bold text-emerald-400">
                Estimated Reorder Cost
              </div>
              <div className="text-xl font-black text-emerald-300 font-mono mt-0.5">
                {formatPKR(lowStockSummary.total_reorder_cost_estimate)}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                Capital required to replenish safety stock
              </div>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-lg p-3 space-y-2 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="p-1.5 bg-orange-500/10 text-orange-400 rounded border border-orange-500/20">
                  <AlertTriangle className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-white tracking-tight">
                    Low Stock &amp; Reorder Planning Sheet
                  </h2>
                  <p className="text-[11px] text-slate-400">
                    Automated stock deficit calculation based on minimum stock and reorder parameters
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 print:hidden">
                <WhatsAppSendButton
                  label="Send to WhatsApp"
                  disabled={lowStockData.length === 0}
                  allowWithoutPhone
                  skipDuplicateCheck
                  printElementRef={lowStockPrintRef}
                  paperSize="a4"
                  orientation="portrait"
                  payload={{
                    documentType: 'report',
                    documentNumber: 'Low Stock & Reorder Sheet',
                    documentDate: getPakistanDateISO(),
                    customerName: 'Low Stock & Purchase Requisition Sheet',
                    totalAmount: 0,
                    paidAmount: 0,
                    remainingBalance: 0,
                  }}
                />
                <button
                  onClick={() => {
                    if (lowStockPrintRef.current) {
                      printReportDocument(
                        lowStockPrintRef.current,
                        'Abrar Medical Store - Low Stock & Purchase Requisition Sheet',
                        { orientation: 'portrait', paperSize: 'legal' }
                      );
                    } else {
                      window.print();
                    }
                  }}
                  disabled={lowStockData.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white rounded text-xs font-semibold cursor-pointer shadow-xs transition-colors border border-slate-700"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Requisition Sheet</span>
                </button>
                <button
                  onClick={exportLowStockToExcel}
                  disabled={lowStockData.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white rounded text-xs font-semibold cursor-pointer shadow-xs transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export Purchase Requisition</span>
                </button>
                <button
                  onClick={fetchLowStock}
                  disabled={lowStockLoading}
                  className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded border border-slate-700 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${lowStockLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-1 print:hidden">
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
                <input
                  type="text"
                  value={lowStockSearch}
                  onChange={(e) => setLowStockSearch(e.target.value)}
                  placeholder="Search code, medicine name..."
                  className="w-full pl-8 pr-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 placeholder-slate-500 text-xs focus:outline-hidden focus:border-emerald-500"
                />
              </div>

              <div>
                <select
                  value={lowStockCompany}
                  onChange={(e) => setLowStockCompany(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded text-slate-200 text-xs focus:outline-hidden focus:border-emerald-500"
                >
                  <option value="ALL">All Pharmaceutical Companies</option>
                  {lowStockCompanies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {lowStockError && (
            <div className="p-3 bg-rose-950/40 border border-rose-800 text-rose-300 rounded text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{lowStockError}</span>
            </div>
          )}

          <ReportZoomWrapper label="Low Stock Requisition Preview Zoom">
            <div ref={lowStockPrintRef} className="space-y-4">
              <PrintDocumentHeader
                title="LOW STOCK & REORDER REQUISITION SHEET"
                subtitle="Automated inventory replenishment report based on minimum safety stock thresholds"
                metaFields={[
                  { label: 'Company Filter', value: lowStockCompany },
                  { label: 'Out of Stock Count', value: `${lowStockSummary.out_of_stock_count} items` },
                  { label: 'Below Reorder Count', value: `${lowStockSummary.low_stock_count} items` },
                  {
                    label: 'Est. Replenishment Cost',
                    value: formatPKR(lowStockSummary.total_reorder_cost_estimate),
                  },
                ]}
              />

              <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] text-left border-collapse">
                    <thead className="bg-slate-950 text-slate-300 uppercase tracking-wider text-[10px] font-bold border-b border-slate-800">
                      <tr>
                        <th className="px-3 py-2 border-r border-slate-850">Item Code</th>
                        <th className="px-3 py-2 border-r border-slate-850 min-w-[170px]">Item Name</th>
                        <th className="px-2.5 py-2 border-r border-slate-850">Company</th>
                        <th className="px-2 py-2 border-r border-slate-850 text-center">Packing</th>
                        <th className="px-2.5 py-2 border-r border-slate-850 text-right text-slate-400">
                          Min Level
                        </th>
                        <th className="px-2.5 py-2 border-r border-slate-850 text-right text-slate-400">
                          Reorder Level
                        </th>
                        <th className="px-3 py-2 border-r border-slate-850 text-right font-black text-rose-300">
                          Current Stock
                        </th>
                        <th className="px-3 py-2 border-r border-slate-850 text-right font-bold text-amber-400">
                          Deficit
                        </th>
                        <th className="px-3 py-2 border-r border-slate-850 text-right font-black text-emerald-300">
                          Suggested Order
                        </th>
                        <th className="px-2.5 py-2 border-r border-slate-850 text-right">Last Cost</th>
                        <th className="px-3 py-2 border-r border-slate-850 text-right font-black text-emerald-400">
                          Est. PO Cost
                        </th>
                        <th className="px-2.5 py-2 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 font-mono">
                      {lowStockLoading && lowStockData.length === 0 ? (
                        <tr>
                          <td colSpan={12} className="py-10 text-center text-slate-400 font-sans">
                            <RefreshCw className="w-5 h-5 animate-spin mx-auto text-emerald-500 mb-1" />
                            <span>Analyzing stock levels against safety reorder limits...</span>
                          </td>
                        </tr>
                      ) : lowStockData.length === 0 ? (
                        <tr>
                          <td colSpan={12} className="py-8 text-center text-slate-400 font-sans">
                            <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto mb-1" />
                            <span className="font-semibold text-slate-200">
                              Excellent! All items meet or exceed minimum stock levels
                            </span>
                          </td>
                        </tr>
                      ) : (
                        lowStockData.map((item) => {
                          const isOut = item.status === 'OUT_OF_STOCK';

                          return (
                            <tr
                              key={item.item_id}
                              className={`hover:bg-slate-800/60 transition-colors ${
                                isOut ? 'bg-rose-950/20 text-rose-200' : 'bg-amber-950/15'
                              }`}
                            >
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-emerald-400 font-bold">
                                {item.item_code}
                              </td>
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 font-sans">
                                <div className="font-semibold text-white">{item.item_name}</div>
                                <div className="text-[10px] text-slate-400 truncate max-w-[200px]">
                                  {item.generic_name || item.category}
                                </div>
                              </td>
                              <td className="px-2.5 py-1.5 whitespace-nowrap border-r border-slate-800/80 font-sans text-slate-300 truncate max-w-[130px]">
                                {item.company_name}
                              </td>
                              <td className="px-2 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-center font-sans text-slate-300">
                                {item.packing}
                              </td>
                              <td className="px-2.5 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right text-slate-400">
                                {item.min_stock_level} pk
                              </td>
                              <td className="px-2.5 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right text-slate-400">
                                {item.reorder_level} pk
                              </td>
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right font-black text-rose-400">
                                {item.current_packs} pk
                              </td>
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right font-bold text-amber-400">
                                -{item.deficit_packs} pk
                              </td>
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right font-black text-emerald-300">
                                {item.suggested_order_packs} pk
                              </td>
                              <td className="px-2.5 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right text-slate-300">
                                {formatPKR(item.last_purchase_rate, false)}
                              </td>
                              <td className="px-3 py-1.5 whitespace-nowrap border-r border-slate-800/80 text-right font-black text-emerald-400">
                                {formatPKR(item.estimated_reorder_cost)}
                              </td>
                              <td className="px-2.5 py-1.5 whitespace-nowrap text-center font-sans">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                    isOut
                                      ? 'bg-rose-600 text-white'
                                      : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                  }`}
                                >
                                  {isOut ? 'OUT OF STOCK' : 'LOW STOCK'}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </ReportZoomWrapper>
        </>
      )}
    </div>
  );
};
