import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Table2,
  BarChart3,
  Printer,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  RefreshCw,
  Filter,
  RotateCcw,
  Search,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ChevronRight,
  ChevronDown,
  Layers,
  Eye,
  ExternalLink,
  ZoomIn,
  ZoomOut,
  CheckCircle2,
  AlertTriangle,
  X,
  Plus,
  Minus,
  SlidersHorizontal,
  TrendingUp,
  MapPin,
  Package,
  Calendar,
  Users,
  Building2,
  UserCheck,
  Tag,
  PieChart as PieChartIcon,
  Activity,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas-pro';
import { api } from '../../services/api';

function getPakistanDateISO(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Karachi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export type DimensionKey =
  | 'item'
  | 'town'
  | 'month'
  | 'customer'
  | 'company'
  | 'salesman'
  | 'category';

export type MeasureKey =
  | 'sales_qty'
  | 'gross_sales_amount'
  | 'discount_amount'
  | 'net_sales_amount'
  | 'purchase_qty'
  | 'purchase_amount'
  | 'sales_return_qty'
  | 'sales_return_amount'
  | 'purchase_return_qty'
  | 'purchase_return_amount'
  | 'net_sales_qty'
  | 'gross_profit';

export interface DimensionDef {
  key: DimensionKey;
  label: string;
  field: string;
}

export interface MeasureDef {
  key: MeasureKey;
  label: string;
  shortLabel: string;
  isCurrency: boolean;
  description: string;
}

export const DIMENSIONS: DimensionDef[] = [
  { key: 'item', label: 'Item', field: 'dim_item' },
  { key: 'town', label: 'Town', field: 'dim_town' },
  { key: 'month', label: 'Month', field: 'dim_month' },
  { key: 'customer', label: 'Customer', field: 'dim_customer' },
  { key: 'company', label: 'Company', field: 'dim_company' },
  { key: 'salesman', label: 'Salesman', field: 'dim_salesman' },
  { key: 'category', label: 'Item Category', field: 'dim_category' },
];

export const MEASURES: MeasureDef[] = [
  {
    key: 'sales_qty',
    label: 'Sales Quantity',
    shortLabel: 'Sales Qty',
    isCurrency: false,
    description: 'Total units sold on completed/posted sales invoices',
  },
  {
    key: 'gross_sales_amount',
    label: 'Gross Sales Amount',
    shortLabel: 'Gross Sales',
    isCurrency: true,
    description: 'Total sales value before line and invoice discounts',
  },
  {
    key: 'discount_amount',
    label: 'Discount Amount',
    shortLabel: 'Discount',
    isCurrency: true,
    description: 'Combined line-level and prorated invoice-level discounts',
  },
  {
    key: 'net_sales_amount',
    label: 'Net Sales Amount',
    shortLabel: 'Net Sales',
    isCurrency: true,
    description: 'Net sales revenue after discounts and sales returns',
  },
  {
    key: 'purchase_qty',
    label: 'Purchase Quantity',
    shortLabel: 'Purchase Qty',
    isCurrency: false,
    description: 'Total units purchased on completed/posted purchase bills',
  },
  {
    key: 'purchase_amount',
    label: 'Purchase Amount',
    shortLabel: 'Purchase Amt',
    isCurrency: true,
    description: 'Total purchase value from supplier bills',
  },
  {
    key: 'sales_return_qty',
    label: 'Sales Return Quantity',
    shortLabel: 'Sale Ret Qty',
    isCurrency: false,
    description: 'Units returned by customers',
  },
  {
    key: 'sales_return_amount',
    label: 'Sales Return Amount',
    shortLabel: 'Sale Ret Amt',
    isCurrency: true,
    description: 'Monetary value of customer sales returns',
  },
  {
    key: 'purchase_return_qty',
    label: 'Purchase Return Quantity',
    shortLabel: 'Pur Ret Qty',
    isCurrency: false,
    description: 'Units returned to suppliers',
  },
  {
    key: 'purchase_return_amount',
    label: 'Purchase Return Amount',
    shortLabel: 'Pur Ret Amt',
    isCurrency: true,
    description: 'Monetary value of supplier purchase returns',
  },
  {
    key: 'net_sales_qty',
    label: 'Net Sales Quantity',
    shortLabel: 'Net Sales Qty',
    isCurrency: false,
    description: 'Sales Quantity minus Sales Return Quantity',
  },
  {
    key: 'gross_profit',
    label: 'Gross Profit',
    shortLabel: 'Gross Profit',
    isCurrency: true,
    description: 'Net Sales minus historical unit cost of goods sold',
  },
];

export interface PredefinedReport {
  id: string;
  number: number;
  title: string;
  subtitle: string;
  rowDims: DimensionKey[];
  colDims: DimensionKey[];
  defaultMeasure?: MeasureKey;
}

export const PREDEFINED_REPORTS: PredefinedReport[] = [
  {
    id: 'item_wise_sales',
    number: 1,
    title: '1. Item-wise Sales',
    subtitle: 'Complete product breakdown across selected period',
    rowDims: ['item'],
    colDims: [],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'town_wise_sales',
    number: 2,
    title: '2. Town-wise Sales',
    subtitle: 'Territory & town sales performance summary',
    rowDims: ['town'],
    colDims: [],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'month_wise_sales',
    number: 3,
    title: '3. Month-wise Sales',
    subtitle: 'Chronological monthly revenue & volume summary',
    rowDims: ['month'],
    colDims: [],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'item_town_sales',
    number: 4,
    title: '4. Item-wise & Town-wise Sales',
    subtitle: 'Items in rows vs Towns across columns',
    rowDims: ['item'],
    colDims: ['town'],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'item_month_sales',
    number: 5,
    title: '5. Item-wise & Month-wise Sales',
    subtitle: 'Items in rows vs Monthly trend columns',
    rowDims: ['item'],
    colDims: ['month'],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'town_month_sales',
    number: 6,
    title: '6. Town-wise & Month-wise Sales',
    subtitle: 'Towns in rows vs Monthly trend columns',
    rowDims: ['town'],
    colDims: ['month'],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'item_town_month_combined',
    number: 7,
    title: '7. Item, Town & Month Combined',
    subtitle: 'Expandable Item + Town hierarchy vs Month columns',
    rowDims: ['item', 'town'],
    colDims: ['month'],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'town_item_comparison',
    number: 8,
    title: '8. Town-wise Item Comparison',
    subtitle: 'Towns in rows vs Items across columns',
    rowDims: ['town'],
    colDims: ['item'],
    defaultMeasure: 'sales_qty',
  },
  {
    id: 'monthly_town_comparison',
    number: 9,
    title: '9. Monthly Town-wise Comparison',
    subtitle: 'Chronological Months in rows vs Towns in columns',
    rowDims: ['month'],
    colDims: ['town'],
    defaultMeasure: 'net_sales_amount',
  },
  {
    id: 'customer_item_sales',
    number: 10,
    title: '10. Customer-wise Item Sales',
    subtitle: 'Customers in rows vs Items across columns',
    rowDims: ['customer'],
    colDims: ['item'],
    defaultMeasure: 'net_sales_amount',
  },
];

const CHART_COLORS = [
  '#059669', // emerald-600
  '#0284c7', // sky-600
  '#7c3aed', // violet-600
  '#d97706', // amber-600
  '#e11d48', // rose-600
  '#0d9488', // teal-600
  '#4f46e5', // indigo-600
  '#ea580c', // orange-600
  '#16a34a', // green-600
  '#2563eb', // blue-600
  '#9333ea', // purple-600
  '#ca8a04', // yellow-600
];

interface CrosstabAnalyticsWorkspaceProps {
  onOpenSalesInvoice?: (invoice: any) => void;
  onOpenPurchaseInvoice?: (purchaseId: number) => void;
}

interface DrilldownModalState {
  open: boolean;
  title: string;
  subtitle: string;
  loading: boolean;
  transactions: any[];
  totals: any | null;
  filterContext: Record<string, string>;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatMonthLabel(ym: string): string {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym || 'Unknown';
  const year = m[1];
  const monthIdx = Number(m[2]) - 1;
  const monName = MONTH_NAMES[monthIdx] || m[2];
  return `${monName} ${year}`;
}

function formatNumber(val: number, isCurrency: boolean, showZeroAsBlank: boolean): string {
  const num = Number(val || 0);
  if (Math.abs(num) < 0.0001) {
    return showZeroAsBlank ? '' : isCurrency ? '0.00' : '0';
  }
  if (isCurrency) {
    return num.toLocaleString('en-PK', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  return Number.isInteger(num)
    ? num.toLocaleString('en-PK')
    : num.toLocaleString('en-PK', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      });
}

export const CrosstabAnalyticsWorkspace: React.FC<CrosstabAnalyticsWorkspaceProps> = ({
  onOpenSalesInvoice,
  onOpenPurchaseInvoice,
}) => {
  // Active Module Tab
  const [activeTab, setActiveTab] = useState<'crosstab' | 'charts' | 'export'>('crosstab');

  // Filter Metadata from local database
  const [meta, setMeta] = useState<{
    towns: string[];
    customers: Array<{ id: number; account_code: string; account_name: string; town_name: string }>;
    items: Array<{ id: number; item_code: string; item_name: string; category: string; company_name: string }>;
    categories: string[];
    companies: string[];
    salesmen: string[];
    invoiceTypes: string[];
    dateBounds: { min_date: string; max_date: string };
  }>({
    towns: [],
    customers: [],
    items: [],
    categories: [],
    companies: [],
    salesmen: [],
    invoiceTypes: ['Cash', 'Credit'],
    dateBounds: { min_date: '2025-01-01', max_date: getPakistanDateISO() },
  });

  // Global Advanced Filters
  const todayIso = useMemo(() => getPakistanDateISO(), []);
  const defaultFromDate = useMemo(() => {
    const d = new Date(`${todayIso}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - 5);
    d.setUTCDate(1);
    return d.toISOString().slice(0, 10);
  }, [todayIso]);

  const [fromDate, setFromDate] = useState<string>(defaultFromDate);
  const [toDate, setToDate] = useState<string>(todayIso);
  const [selectedTown, setSelectedTown] = useState<string>('ALL');
  const [selectedCustomer, setSelectedCustomer] = useState<string>('ALL');
  const [itemCodeFilter, setItemCodeFilter] = useState<string>('');
  const [itemNameFilter, setItemNameFilter] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedCompany, setSelectedCompany] = useState<string>('ALL');
  const [selectedSalesman, setSelectedSalesman] = useState<string>('ALL');
  const [selectedTransactionType, setSelectedTransactionType] = useState<string>('ALL');
  const [selectedInvoiceType, setSelectedInvoiceType] = useState<string>('ALL');
  const [comparePreviousPeriod, setComparePreviousPeriod] = useState<boolean>(true);
  const [showFiltersPanel, setShowFiltersPanel] = useState<boolean>(true);

  // Crosstab Configuration
  const [activePredefinedId, setActivePredefinedId] = useState<string>('item_town_sales');
  const [rowDims, setRowDims] = useState<DimensionKey[]>(['item']);
  const [colDims, setColDims] = useState<DimensionKey[]>(['town']);
  const [selectedMeasure, setSelectedMeasure] = useState<MeasureKey>('net_sales_amount');
  const [showZeroAsBlank, setShowZeroAsBlank] = useState<boolean>(false);
  const [showPercentShare, setShowPercentShare] = useState<boolean>(true);
  const [matrixSearch, setMatrixSearch] = useState<string>('');
  const [sortColumnKey, setSortColumnKey] = useState<string>('__ROW_TOTAL__');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [rowLimit, setRowLimit] = useState<number>(250);

  // Query Data State
  const [cells, setCells] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>({
    tx_count: 0,
    line_count: 0,
    sales_qty: 0,
    gross_sales_amount: 0,
    discount_amount: 0,
    net_sales_amount: 0,
    purchase_qty: 0,
    purchase_amount: 0,
    sales_return_qty: 0,
    sales_return_amount: 0,
    purchase_return_qty: 0,
    purchase_return_amount: 0,
    net_sales_qty: 0,
    gross_profit: 0,
    reliable_cost_lines: 0,
    total_sales_lines: 0,
  });
  const [previousPeriod, setPreviousPeriod] = useState<any | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isOfflineData, setIsOfflineData] = useState<boolean>(false);

  // Visual Analytics (Tab 2) Configuration
  const [activeChartId, setActiveChartId] = useState<
    | 'ALL'
    | 'A_MONTHLY_TREND'
    | 'B_TOWN_COMPARISON'
    | 'C_TOP_ITEMS'
    | 'D_DISTRIBUTION'
    | 'E_ITEM_MONTHLY'
    | 'F_TOWN_MONTHLY'
    | 'G_PURCHASE_VS_SALES'
    | 'H_SALES_RETURNS'
  >('ALL');
  const [chartAMode, setChartAMode] = useState<'line' | 'bar'>('line');
  const [chartAMetric, setChartAMetric] = useState<'amount' | 'qty'>('amount');
  const [chartBSort, setChartBSort] = useState<'desc' | 'asc'>('desc');
  const [chartBMetric, setChartBMetric] = useState<'amount' | 'qty'>('amount');
  const [chartCTopN, setChartCTopN] = useState<10 | 20 | 50>(10);
  const [chartCRankBy, setChartCRankBy] = useState<'amount' | 'qty'>('amount');
  const [chartDType, setChartDType] = useState<'donut' | 'pie'>('donut');
  const [chartDDimension, setChartDDimension] = useState<'town' | 'category'>('town');
  const [chartEType, setChartEType] = useState<'line' | 'bar'>('line');
  const [chartESelectedItems, setChartESelectedItems] = useState<string[]>([]);
  const [chartFType, setChartFType] = useState<'bar' | 'line'>('bar');
  const [chartFSelectedTowns, setChartFSelectedTowns] = useState<string[]>([]);
  const [chartGMetric, setChartGMetric] = useState<'amount' | 'qty'>('amount');
  const [chartHMetric, setChartHMetric] = useState<'amount' | 'qty'>('amount');
  const [showChartDataLabels, setShowChartDataLabels] = useState<boolean>(true);
  const [chartZoom, setChartZoom] = useState<number>(100);
  const [hoveredTooltip, setHoveredTooltip] = useState<{
    title: string;
    valueLabel: string;
    percentLabel?: string;
    subtitle?: string;
  } | null>(null);

  // Export & Print Configuration (Tab 3)
  const [printOrientation, setPrintOrientation] = useState<'auto' | 'portrait' | 'landscape'>('auto');
  const [printScope, setPrintScope] = useState<'crosstab' | 'charts' | 'combined'>('crosstab');
  const [exportBusy, setExportBusy] = useState<string | null>(null);

  // Drill-Down Modal State
  const [drilldown, setDrilldown] = useState<DrilldownModalState>({
    open: false,
    title: '',
    subtitle: '',
    loading: false,
    transactions: [],
    totals: null,
    filterContext: {},
  });
  const [drilldownSearch, setDrilldownSearch] = useState<string>('');
  const [openingInvoiceId, setOpeningInvoiceId] = useState<number | null>(null);

  // Refs for Export / Print
  const chartsContainerRef = useRef<HTMLDivElement | null>(null);
  const printAreaRef = useRef<HTMLDivElement | null>(null);

  // Load Metadata on Mount
  useEffect(() => {
    let mounted = true;
    api
      .getCrosstabAnalyticsMeta()
      .then((res) => {
        if (!mounted || !res?.success) return;
        setMeta({
          towns: Array.isArray(res.towns) ? res.towns : [],
          customers: Array.isArray(res.customers) ? res.customers : [],
          items: Array.isArray(res.items) ? res.items : [],
          categories: Array.isArray(res.categories) ? res.categories : [],
          companies: Array.isArray(res.companies) ? res.companies : [],
          salesmen: Array.isArray(res.salesmen) ? res.salesmen : [],
          invoiceTypes: Array.isArray(res.invoiceTypes) ? res.invoiceTypes : ['Cash', 'Credit'],
          dateBounds: res.dateBounds || { min_date: '2025-01-01', max_date: todayIso },
        });
        if (res.dateBounds?.min_date && res.dateBounds.min_date < defaultFromDate) {
          // Ensure default date window includes existing database transactions
          setFromDate(res.dateBounds.min_date);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [todayIso, defaultFromDate]);

  // Query Unified Analytics Data whenever any Filter changes
  const fetchAnalyticsData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.queryCrosstabAnalytics({
        fromDate,
        toDate,
        town: selectedTown,
        customer: selectedCustomer,
        itemCode: itemCodeFilter,
        itemName: itemNameFilter,
        category: selectedCategory,
        company: selectedCompany,
        salesman: selectedSalesman,
        transactionType: selectedTransactionType,
        invoiceType: selectedInvoiceType,
        dimensions: 'item,town,month,customer,company,salesman,category',
        comparePreviousPeriod,
      });
      if (res && res.success) {
        setCells(Array.isArray(res.cells) ? res.cells : []);
        setSummary(
          res.summary || {
            tx_count: 0,
            line_count: 0,
            sales_qty: 0,
            gross_sales_amount: 0,
            discount_amount: 0,
            net_sales_amount: 0,
            purchase_qty: 0,
            purchase_amount: 0,
            sales_return_qty: 0,
            sales_return_amount: 0,
            purchase_return_qty: 0,
            purchase_return_amount: 0,
            net_sales_qty: 0,
            gross_profit: 0,
            reliable_cost_lines: 0,
            total_sales_lines: 0,
          }
        );
        setPreviousPeriod(res.previousPeriod || null);
        setIsOfflineData(Boolean(res.offline));
      } else {
        setError(res?.error || 'Failed to load crosstab analytics data.');
      }
    } catch (err: any) {
      setError(err?.message || 'Error loading crosstab analytics.');
    } finally {
      setLoading(false);
    }
  }, [
    fromDate,
    toDate,
    selectedTown,
    selectedCustomer,
    itemCodeFilter,
    itemNameFilter,
    selectedCategory,
    selectedCompany,
    selectedSalesman,
    selectedTransactionType,
    selectedInvoiceType,
    comparePreviousPeriod,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchAnalyticsData();
    }, 120);
    return () => clearTimeout(timer);
  }, [fetchAnalyticsData]);

  // Predefined Report Selection Handler
  const handleSelectPredefinedReport = (rep: PredefinedReport) => {
    setActivePredefinedId(rep.id);
    setRowDims([...rep.rowDims]);
    setColDims([...rep.colDims]);
    if (rep.defaultMeasure) {
      setSelectedMeasure(rep.defaultMeasure);
    }
    setCollapsedGroups({});
    setSortColumnKey(rep.rowDims.includes('month') ? '__ROW_KEY__' : '__ROW_TOTAL__');
    setSortDirection(rep.rowDims.includes('month') ? 'asc' : 'desc');
  };

  // Clear All Filters
  const handleClearFilters = () => {
    setFromDate(meta.dateBounds?.min_date || defaultFromDate);
    setToDate(todayIso);
    setSelectedTown('ALL');
    setSelectedCustomer('ALL');
    setItemCodeFilter('');
    setItemNameFilter('');
    setSelectedCategory('ALL');
    setSelectedCompany('ALL');
    setSelectedSalesman('ALL');
    setSelectedTransactionType('ALL');
    setSelectedInvoiceType('ALL');
    setMatrixSearch('');
  };

  // Quick Date Range Presets
  const applyDatePreset = (preset: 'THIS_MONTH' | 'LAST_3M' | 'LAST_6M' | 'THIS_YEAR' | 'ALL_TIME') => {
    const now = new Date(`${todayIso}T00:00:00Z`);
    if (preset === 'THIS_MONTH') {
      setFromDate(`${todayIso.slice(0, 7)}-01`);
      setToDate(todayIso);
    } else if (preset === 'LAST_3M') {
      now.setUTCMonth(now.getUTCMonth() - 2);
      now.setUTCDate(1);
      setFromDate(now.toISOString().slice(0, 10));
      setToDate(todayIso);
    } else if (preset === 'LAST_6M') {
      now.setUTCMonth(now.getUTCMonth() - 5);
      now.setUTCDate(1);
      setFromDate(now.toISOString().slice(0, 10));
      setToDate(todayIso);
    } else if (preset === 'THIS_YEAR') {
      setFromDate(`${todayIso.slice(0, 4)}-01-01`);
      setToDate(todayIso);
    } else if (preset === 'ALL_TIME') {
      setFromDate(meta.dateBounds?.min_date || '2020-01-01');
      setToDate(meta.dateBounds?.max_date || todayIso);
    }
  };

  // Toggle Dimension Assignment (Row / Column / Unused)
  const assignDimensionRole = (dim: DimensionKey, role: 'row' | 'col' | 'none') => {
    setActivePredefinedId('custom');
    const nextRows = rowDims.filter((d) => d !== dim);
    const nextCols = colDims.filter((d) => d !== dim);
    if (role === 'row') {
      nextRows.push(dim);
    } else if (role === 'col') {
      nextCols.push(dim);
    }
    if (nextRows.length === 0) {
      // Ensure at least 1 row dimension is always active
      const fallback = DIMENSIONS.find((d) => !nextCols.includes(d.key))?.key || 'item';
      nextRows.push(fallback);
    }
    setRowDims(nextRows);
    setColDims(nextCols);
    setCollapsedGroups({});
  };

  const activeMeasureDef = useMemo(
    () => MEASURES.find((m) => m.key === selectedMeasure) || MEASURES[3],
    [selectedMeasure]
  );

  const hasReliableCostData = useMemo(() => {
    const totalSalesLines = Number(summary?.total_sales_lines || 0);
    const reliableLines = Number(summary?.reliable_cost_lines || 0);
    return totalSalesLines === 0 || reliableLines > 0;
  }, [summary]);

  // ============================================================================
  // DYNAMIC PIVOT MATRIX ENGINE
  // ============================================================================
  const pivotMatrix = useMemo(() => {
    const getDimValue = (cell: any, dim: DimensionKey): string => {
      switch (dim) {
        case 'item':
          return String(cell.dim_item || `${cell.item_code || ''} - ${cell.item_name || ''}`).trim() || 'Unknown Item';
        case 'town':
          return String(cell.dim_town || 'Unspecified Town');
        case 'month':
          return String(cell.dim_month || 'Unknown');
        case 'customer':
          return String(cell.dim_customer || 'Walk-in Customer');
        case 'company':
          return String(cell.dim_company || 'Unspecified Company');
        case 'salesman':
          return String(cell.dim_salesman || 'Counter / Direct');
        case 'category':
          return String(cell.dim_category || 'Uncategorized');
      }
    };

    // Collect distinct column keys
    const colKeyMap = new Map<string, string[]>();
    if (colDims.length === 0) {
      colKeyMap.set('__VALUE__', [activeMeasureDef.label]);
    } else {
      for (const c of cells) {
        const parts = colDims.map((d) => getDimValue(c, d));
        const key = parts.join(' || ');
        if (!colKeyMap.has(key)) {
          colKeyMap.set(key, parts);
        }
      }
    }

    // Sort columns: strictly chronological if column dimension includes month, otherwise alphabetical
    const sortedColKeys = Array.from(colKeyMap.keys()).sort((a, b) => {
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    });

    const columns = sortedColKeys.map((key) => {
      const parts = colKeyMap.get(key) || [key];
      const displayLabel = parts
        .map((p, idx) => (colDims[idx] === 'month' ? formatMonthLabel(p) : p))
        .join(' / ');
      const drillFilters: Record<string, string> = {};
      if (colDims.length > 0) {
        colDims.forEach((d, idx) => {
          drillFilters[`drill_${d}`] = parts[idx];
        });
      }
      return {
        key,
        parts,
        label: displayLabel,
        drillFilters,
      };
    });

    // Aggregate rows
    interface PivotRow {
      rowKey: string;
      rowParts: string[];
      itemCode?: string;
      drillFilters: Record<string, string>;
      values: Record<string, number>;
      rowTotal: number;
    }

    const rowMap = new Map<string, PivotRow>();
    const colTotals: Record<string, number> = {};
    for (const col of columns) {
      colTotals[col.key] = 0;
    }
    let grandTotal = 0;

    const searchLow = matrixSearch.trim().toLowerCase();

    for (const c of cells) {
      const rowParts = rowDims.map((d) => getDimValue(c, d));
      if (searchLow) {
        const matchesRow = rowParts.some((p) => p.toLowerCase().includes(searchLow));
        if (!matchesRow) continue;
      }
      const rowKey = rowParts.join(' || ');
      const colKey =
        colDims.length === 0 ? '__VALUE__' : colDims.map((d) => getDimValue(c, d)).join(' || ');
      const val = Number(c[selectedMeasure] || 0);

      let rowObj = rowMap.get(rowKey);
      if (!rowObj) {
        const drillFilters: Record<string, string> = {};
        rowDims.forEach((d, idx) => {
          drillFilters[`drill_${d}`] = rowParts[idx];
        });
        if (rowDims.includes('item') && c.item_code) {
          drillFilters.drill_item_code = String(c.item_code);
        }
        rowObj = {
          rowKey,
          rowParts,
          itemCode: c.item_code ? String(c.item_code) : undefined,
          drillFilters,
          values: {},
          rowTotal: 0,
        };
        rowMap.set(rowKey, rowObj);
      }

      rowObj.values[colKey] = Number((rowObj.values[colKey] || 0) + val);
      rowObj.rowTotal = Number(rowObj.rowTotal + val);
      colTotals[colKey] = Number((colTotals[colKey] || 0) + val);
      grandTotal = Number(grandTotal + val);
    }

    // Sort rows
    const rows = Array.from(rowMap.values());
    rows.sort((a, b) => {
      let cmp = 0;
      if (sortColumnKey === '__ROW_KEY__') {
        cmp = a.rowKey.localeCompare(b.rowKey, undefined, { numeric: true, sensitivity: 'base' });
      } else if (sortColumnKey === '__ROW_TOTAL__') {
        cmp = a.rowTotal - b.rowTotal;
      } else {
        const va = Number(a.values[sortColumnKey] || 0);
        const vb = Number(b.values[sortColumnKey] || 0);
        cmp = va - vb;
      }
      if (cmp === 0) {
        cmp = a.rowKey.localeCompare(b.rowKey, undefined, { numeric: true, sensitivity: 'base' });
      }
      return sortDirection === 'asc' ? cmp : -cmp;
    });

    // Build Group Hierarchy when rowDims.length > 1
    interface GroupHeaderRow {
      type: 'group';
      groupKey: string;
      groupLabel: string;
      childCount: number;
      values: Record<string, number>;
      rowTotal: number;
      drillFilters: Record<string, string>;
    }
    interface DataDisplayRow {
      type: 'data';
      row: PivotRow;
      parentGroupKey?: string;
    }
    type DisplayRow = GroupHeaderRow | DataDisplayRow;

    const displayRows: DisplayRow[] = [];
    if (rowDims.length <= 1) {
      for (const r of rows) {
        displayRows.push({ type: 'data', row: r });
      }
    } else {
      // Group by first row dimension
      const groupBuckets = new Map<
        string,
        {
          groupKey: string;
          groupLabel: string;
          children: PivotRow[];
          values: Record<string, number>;
          rowTotal: number;
          drillFilters: Record<string, string>;
        }
      >();
      for (const r of rows) {
        const gKey = r.rowParts[0];
        let bucket = groupBuckets.get(gKey);
        if (!bucket) {
          const df: Record<string, string> = { [`drill_${rowDims[0]}`]: gKey };
          if (rowDims[0] === 'item' && r.itemCode) {
            df.drill_item_code = r.itemCode;
          }
          bucket = {
            groupKey: gKey,
            groupLabel: rowDims[0] === 'month' ? formatMonthLabel(gKey) : gKey,
            children: [],
            values: {},
            rowTotal: 0,
            drillFilters: df,
          };
          groupBuckets.set(gKey, bucket);
        }
        bucket.children.push(r);
        bucket.rowTotal += r.rowTotal;
        for (const [ck, cv] of Object.entries(r.values)) {
          bucket.values[ck] = (bucket.values[ck] || 0) + cv;
        }
      }

      const sortedBuckets = Array.from(groupBuckets.values()).sort((a, b) => {
        if (sortColumnKey === '__ROW_KEY__') {
          const cmp = a.groupKey.localeCompare(b.groupKey, undefined, { numeric: true });
          return sortDirection === 'asc' ? cmp : -cmp;
        }
        const cmp = a.rowTotal - b.rowTotal;
        return sortDirection === 'asc' ? cmp : -cmp;
      });

      for (const b of sortedBuckets) {
        displayRows.push({
          type: 'group',
          groupKey: b.groupKey,
          groupLabel: b.groupLabel,
          childCount: b.children.length,
          values: b.values,
          rowTotal: b.rowTotal,
          drillFilters: b.drillFilters,
        });
        if (!collapsedGroups[b.groupKey]) {
          for (const child of b.children) {
            displayRows.push({
              type: 'data',
              row: child,
              parentGroupKey: b.groupKey,
            });
          }
        }
      }
    }

    return {
      columns,
      rows,
      displayRows,
      colTotals,
      grandTotal,
    };
  }, [
    cells,
    rowDims,
    colDims,
    selectedMeasure,
    activeMeasureDef,
    matrixSearch,
    sortColumnKey,
    sortDirection,
    collapsedGroups,
  ]);

  // ============================================================================
  // CHARTS & VISUAL ANALYTICS AGGREGATIONS (TAB 2)
  // ============================================================================
  const chartData = useMemo(() => {
    // A. Monthly Sales Trend & G. Purchase vs Sales & H. Sales and Returns
    const monthMap = new Map<
      string,
      {
        month: string;
        label: string;
        salesAmount: number;
        salesQty: number;
        purchaseAmount: number;
        purchaseQty: number;
        salesReturnAmount: number;
        salesReturnQty: number;
      }
    >();

    // B. Town-wise Sales Comparison
    const townMap = new Map<string, { town: string; salesAmount: number; salesQty: number }>();

    // C. Top Selling Items
    const itemMap = new Map<
      string,
      { item: string; itemCode: string; itemName: string; salesAmount: number; salesQty: number }
    >();

    // D. Category Distribution
    const categoryMap = new Map<string, { category: string; salesAmount: number; salesQty: number }>();

    // E. Item x Month matrix
    const itemMonthMap = new Map<string, Map<string, number>>();

    // F. Town x Month matrix
    const townMonthMap = new Map<string, Map<string, number>>();

    for (const c of cells) {
      const mKey = String(c.dim_month || 'Unknown');
      const tKey = String(c.dim_town || 'Unspecified Town');
      const iKey = String(c.dim_item || 'Unknown Item');
      const catKey = String(c.dim_category || 'Uncategorized');

      const sAmt = Number(c.net_sales_amount || 0);
      const sQty = Number(c.sales_qty || 0);
      const pAmt = Number(c.purchase_amount || 0);
      const pQty = Number(c.purchase_qty || 0);
      const srAmt = Number(c.sales_return_amount || 0);
      const srQty = Number(c.sales_return_qty || 0);

      // Month bucket
      let mObj = monthMap.get(mKey);
      if (!mObj) {
        mObj = {
          month: mKey,
          label: formatMonthLabel(mKey),
          salesAmount: 0,
          salesQty: 0,
          purchaseAmount: 0,
          purchaseQty: 0,
          salesReturnAmount: 0,
          salesReturnQty: 0,
        };
        monthMap.set(mKey, mObj);
      }
      mObj.salesAmount += sAmt;
      mObj.salesQty += sQty;
      mObj.purchaseAmount += pAmt;
      mObj.purchaseQty += pQty;
      mObj.salesReturnAmount += srAmt;
      mObj.salesReturnQty += srQty;

      // Town bucket
      let tObj = townMap.get(tKey);
      if (!tObj) {
        tObj = { town: tKey, salesAmount: 0, salesQty: 0 };
        townMap.set(tKey, tObj);
      }
      tObj.salesAmount += sAmt;
      tObj.salesQty += sQty;

      // Item bucket
      let iObj = itemMap.get(iKey);
      if (!iObj) {
        iObj = {
          item: iKey,
          itemCode: String(c.item_code || ''),
          itemName: String(c.item_name || iKey),
          salesAmount: 0,
          salesQty: 0,
        };
        itemMap.set(iKey, iObj);
      }
      iObj.salesAmount += sAmt;
      iObj.salesQty += sQty;

      // Category bucket
      let catObj = categoryMap.get(catKey);
      if (!catObj) {
        catObj = { category: catKey, salesAmount: 0, salesQty: 0 };
        categoryMap.set(catKey, catObj);
      }
      catObj.salesAmount += sAmt;
      catObj.salesQty += sQty;

      // Item x Month
      if (!itemMonthMap.has(iKey)) {
        itemMonthMap.set(iKey, new Map());
      }
      const im = itemMonthMap.get(iKey)!;
      im.set(mKey, (im.get(mKey) || 0) + sAmt);

      // Town x Month
      if (!townMonthMap.has(tKey)) {
        townMonthMap.set(tKey, new Map());
      }
      const tm = townMonthMap.get(tKey)!;
      tm.set(mKey, (tm.get(mKey) || 0) + sAmt);
    }

    const monthsChronological = Array.from(monthMap.values()).sort((a, b) =>
      a.month.localeCompare(b.month)
    );

    const townsSorted = Array.from(townMap.values())
      .filter((t) => Math.abs(t.salesAmount) > 0 || Math.abs(t.salesQty) > 0)
      .sort((a, b) => {
        const va = chartBMetric === 'amount' ? a.salesAmount : a.salesQty;
        const vb = chartBMetric === 'amount' ? b.salesAmount : b.salesQty;
        return chartBSort === 'desc' ? vb - va : va - vb;
      });

    const topItems = Array.from(itemMap.values())
      .filter((i) => i.salesAmount > 0 || i.salesQty > 0)
      .sort((a, b) => {
        const va = chartCRankBy === 'amount' ? a.salesAmount : a.salesQty;
        const vb = chartCRankBy === 'amount' ? b.salesAmount : b.salesQty;
        return vb - va;
      })
      .slice(0, chartCTopN);

    const distributionRaw =
      chartDDimension === 'town'
        ? Array.from(townMap.values())
            .filter((t) => t.salesAmount > 0)
            .map((t) => ({ name: t.town, value: t.salesAmount, drillKey: 'drill_town' }))
        : Array.from(categoryMap.values())
            .filter((c) => c.salesAmount > 0)
            .map((c) => ({ name: c.category, value: c.salesAmount, drillKey: 'drill_category' }));
    distributionRaw.sort((a, b) => b.value - a.value);
    const totalDistValue = distributionRaw.reduce((acc, d) => acc + d.value, 0);
    const distributionSlices = distributionRaw.slice(0, 10).map((d, idx) => ({
      ...d,
      color: CHART_COLORS[idx % CHART_COLORS.length],
      percent: totalDistValue > 0 ? (d.value / totalDistValue) * 100 : 0,
    }));

    const allRankedItems = Array.from(itemMap.values())
      .sort((a, b) => b.salesAmount - a.salesAmount)
      .map((i) => i.item);
    const allRankedTowns = Array.from(townMap.values())
      .sort((a, b) => b.salesAmount - a.salesAmount)
      .map((t) => t.town);

    return {
      monthsChronological,
      townsSorted,
      topItems,
      distributionSlices,
      totalDistValue,
      itemMonthMap,
      townMonthMap,
      allRankedItems,
      allRankedTowns,
    };
  }, [cells, chartBMetric, chartBSort, chartCRankBy, chartCTopN, chartDDimension]);

  // Auto-populate default selected items & towns for Chart E & Chart F
  useEffect(() => {
    if (chartESelectedItems.length === 0 && chartData.allRankedItems.length > 0) {
      setChartESelectedItems(chartData.allRankedItems.slice(0, 4));
    }
  }, [chartData.allRankedItems, chartESelectedItems.length]);

  useEffect(() => {
    if (chartFSelectedTowns.length === 0 && chartData.allRankedTowns.length > 0) {
      setChartFSelectedTowns(chartData.allRankedTowns.slice(0, 4));
    }
  }, [chartData.allRankedTowns, chartFSelectedTowns.length]);

  // ============================================================================
  // DRILL-DOWN TRANSACTION MODAL HANDLER
  // ============================================================================
  const openDrilldown = useCallback(
    async (title: string, subtitle: string, extraDrillParams: Record<string, string>) => {
      setDrilldown({
        open: true,
        title,
        subtitle,
        loading: true,
        transactions: [],
        totals: null,
        filterContext: extraDrillParams,
      });
      setDrilldownSearch('');

      try {
        const res = await api.getCrosstabDrilldown({
          fromDate,
          toDate,
          town: selectedTown,
          customer: selectedCustomer,
          itemCode: itemCodeFilter,
          itemName: itemNameFilter,
          category: selectedCategory,
          company: selectedCompany,
          salesman: selectedSalesman,
          transactionType: selectedTransactionType,
          invoiceType: selectedInvoiceType,
          ...extraDrillParams,
        });
        if (res && res.success) {
          setDrilldown((prev) => ({
            ...prev,
            loading: false,
            transactions: Array.isArray(res.transactions) ? res.transactions : [],
            totals: res.totals || null,
          }));
        } else {
          setDrilldown((prev) => ({ ...prev, loading: false }));
        }
      } catch {
        setDrilldown((prev) => ({ ...prev, loading: false }));
      }
    },
    [
      fromDate,
      toDate,
      selectedTown,
      selectedCustomer,
      itemCodeFilter,
      itemNameFilter,
      selectedCategory,
      selectedCompany,
      selectedSalesman,
      selectedTransactionType,
      selectedInvoiceType,
    ]
  );

  // Open Original Sales or Purchase Invoice from Drilldown without duplicating
  const handleOpenOriginalInvoice = async (tx: any) => {
    const invoiceId = Number(tx?.invoice_id || 0);
    if (!invoiceId) return;
    const txType = String(tx?.tx_type || '').toUpperCase();
    if (txType === 'PURCHASE' && onOpenPurchaseInvoice) {
      setDrilldown((prev) => ({ ...prev, open: false }));
      onOpenPurchaseInvoice(invoiceId);
      return;
    }
    if (txType === 'SALE' && onOpenSalesInvoice) {
      setOpeningInvoiceId(invoiceId);
      try {
        const details = await api.getSaleDetails(invoiceId);
        const saleObj = details?.sale || details?.data;
        if (saleObj) {
          setDrilldown((prev) => ({ ...prev, open: false }));
          onOpenSalesInvoice(saleObj);
        }
      } catch {
        // Fallback minimal invoice payload
        setDrilldown((prev) => ({ ...prev, open: false }));
        onOpenSalesInvoice({ id: invoiceId, invoice_number: tx.invoice_number });
      } finally {
        setOpeningInvoiceId(null);
      }
    }
  };

  // ============================================================================
  // EXPORT & PRINT HANDLERS
  // ============================================================================
  const activeReportTitle = useMemo(() => {
    const found = PREDEFINED_REPORTS.find((r) => r.id === activePredefinedId);
    if (found) return found.title.replace(/^\d+\.\s*/, '');
    const rLabels = rowDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label || d).join(' + ');
    const cLabels =
      colDims.length > 0
        ? colDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label || d).join(' + ')
        : 'Summary';
    return `${rLabels} vs ${cLabels} (${activeMeasureDef.label})`;
  }, [activePredefinedId, rowDims, colDims, activeMeasureDef]);

  const activeFiltersSummaryText = useMemo(() => {
    const parts: string[] = [`Period: ${fromDate} to ${toDate}`];
    if (selectedTown !== 'ALL') parts.push(`Town: ${selectedTown}`);
    if (selectedCustomer !== 'ALL') parts.push(`Customer: ${selectedCustomer}`);
    if (itemCodeFilter) parts.push(`Item Code: ${itemCodeFilter}`);
    if (itemNameFilter) parts.push(`Item Name: ${itemNameFilter}`);
    if (selectedCategory !== 'ALL') parts.push(`Category: ${selectedCategory}`);
    if (selectedCompany !== 'ALL') parts.push(`Company: ${selectedCompany}`);
    if (selectedSalesman !== 'ALL') parts.push(`Salesman: ${selectedSalesman}`);
    if (selectedTransactionType !== 'ALL') parts.push(`Tx Type: ${selectedTransactionType}`);
    if (selectedInvoiceType !== 'ALL') parts.push(`Inv Type: ${selectedInvoiceType}`);
    return parts.join(' | ');
  }, [
    fromDate,
    toDate,
    selectedTown,
    selectedCustomer,
    itemCodeFilter,
    itemNameFilter,
    selectedCategory,
    selectedCompany,
    selectedSalesman,
    selectedTransactionType,
    selectedInvoiceType,
  ]);

  // 1. Export Crosstab to Excel (.xlsx) preserving genuine numeric cell values
  const handleExportCrosstabExcel = () => {
    setExportBusy('excel');
    try {
      const wb = XLSX.utils.book_new();
      const aoa: any[][] = [];

      aoa.push(['ABRAR MEDICAL STORE - ADVANCED CROSSTAB & VISUAL ANALYTICS']);
      aoa.push([`Report: ${activeReportTitle} — Measure: ${activeMeasureDef.label}`]);
      aoa.push([activeFiltersSummaryText]);
      aoa.push([`Generated On: ${new Date().toLocaleString()}`]);
      aoa.push([]);

      // Header Row
      const rowDimHeaders = rowDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label || d);
      const colHeaders = pivotMatrix.columns.map((c) => c.label);
      const headerRow = [...rowDimHeaders, ...colHeaders, `Total (${activeMeasureDef.shortLabel})`];
      if (showPercentShare) {
        headerRow.push('% Share');
      }
      aoa.push(headerRow);

      // Data Rows (numbers pushed as raw numeric primitives so Excel stores them as Numbers)
      for (const r of pivotMatrix.rows) {
        const rowCells: any[] = r.rowParts.map((p, idx) =>
          rowDims[idx] === 'month' ? formatMonthLabel(p) : p
        );
        for (const col of pivotMatrix.columns) {
          const val = Number((r.values[col.key] || 0).toFixed(2));
          rowCells.push(showZeroAsBlank && val === 0 ? '' : val);
        }
        const rowTot = Number(r.rowTotal.toFixed(2));
        rowCells.push(rowTot);
        if (showPercentShare) {
          const pct =
            Math.abs(pivotMatrix.grandTotal) > 0.0001
              ? Number(((r.rowTotal / pivotMatrix.grandTotal) * 100).toFixed(2))
              : 0;
          rowCells.push(pct);
        }
        aoa.push(rowCells);
      }

      // Grand Total Footer Row
      const footerCells: any[] = rowDims.map((_, idx) => (idx === 0 ? 'GRAND TOTAL' : ''));
      for (const col of pivotMatrix.columns) {
        footerCells.push(Number((pivotMatrix.colTotals[col.key] || 0).toFixed(2)));
      }
      footerCells.push(Number(pivotMatrix.grandTotal.toFixed(2)));
      if (showPercentShare) {
        footerCells.push(100);
      }
      aoa.push(footerCells);

      const ws = XLSX.utils.aoa_to_sheet(aoa);

      // Auto-size columns
      const colWidths = headerRow.map((h, i) => ({
        wch: i < rowDims.length ? 28 : Math.max(String(h || '').length + 4, 14),
      }));
      ws['!cols'] = colWidths;

      XLSX.utils.book_append_sheet(wb, ws, 'Crosstab Matrix');
      const safeName = activeReportTitle.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
      XLSX.writeFile(wb, `AMS_Crosstab_${safeName}_${fromDate}_to_${toDate}.xlsx`);
    } finally {
      setExportBusy(null);
    }
  };

  // 2. Export Crosstab to PDF
  const handleExportCrosstabPdf = () => {
    setExportBusy('crosstab_pdf');
    try {
      const totalCols = rowDims.length + pivotMatrix.columns.length + (showPercentShare ? 2 : 1);
      const isWide =
        printOrientation === 'landscape' || (printOrientation === 'auto' && totalCols > 5);
      const doc = new jsPDF({
        orientation: isWide ? 'landscape' : 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const margin = 10;

      // Header block
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.text('ABRAR MEDICAL STORE — CROSSTAB ANALYTICS REPORT', margin, 13);

      doc.setFontSize(10);
      doc.text(`${activeReportTitle}  |  Measure: ${activeMeasureDef.label}`, margin, 19);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.text(activeFiltersSummaryText, margin, 24);
      doc.text(`Printed: ${new Date().toLocaleString()}`, pageW - margin, 13, { align: 'right' });

      // Table Layout
      const rowHeaders = rowDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label || d);
      const maxMatrixColsInPdf = isWide ? 12 : 7;
      const visibleCols = pivotMatrix.columns.slice(0, maxMatrixColsInPdf);
      const allCols = [
        ...rowHeaders.map((h) => ({ label: h, isRowHeader: true })),
        ...visibleCols.map((c) => ({ label: c.label, isRowHeader: false, key: c.key })),
        { label: 'Row Total', isRowHeader: false, key: '__TOTAL__' },
      ];

      const usableW = pageW - margin * 2;
      const rowHeaderW = Math.min(55, usableW * 0.28) / Math.max(rowHeaders.length, 1);
      const dataColW =
        (usableW - rowHeaderW * rowHeaders.length) /
        Math.max(allCols.length - rowHeaders.length, 1);

      let y = 30;
      const rowH = 6.2;

      const drawHeaderRow = (currY: number) => {
        doc.setFillColor(15, 23, 42);
        doc.rect(margin, currY, usableW, rowH + 1, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        let x = margin;
        allCols.forEach((col) => {
          const w = col.isRowHeader ? rowHeaderW : dataColW;
          const txt = String(col.label || '').slice(0, 18);
          if (col.isRowHeader) {
            doc.text(txt, x + 1.5, currY + 4.5);
          } else {
            doc.text(txt, x + w - 1.5, currY + 4.5, { align: 'right' });
          }
          x += w;
        });
        doc.setTextColor(15, 23, 42);
        return currY + rowH + 1;
      };

      y = drawHeaderRow(y);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);

      pivotMatrix.rows.forEach((r, rIdx) => {
        if (y + rowH > pageH - 15) {
          doc.addPage();
          y = 14;
          y = drawHeaderRow(y);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(7.2);
        }
        if (rIdx % 2 === 1) {
          doc.setFillColor(248, 250, 252);
          doc.rect(margin, y, usableW, rowH, 'F');
        }
        let x = margin;
        r.rowParts.forEach((part, pIdx) => {
          const formatted = rowDims[pIdx] === 'month' ? formatMonthLabel(part) : part;
          doc.text(String(formatted || '').slice(0, 26), x + 1.5, y + 4.3);
          x += rowHeaderW;
        });
        visibleCols.forEach((col) => {
          const val = Number(r.values[col.key] || 0);
          const txt = formatNumber(val, activeMeasureDef.isCurrency, showZeroAsBlank);
          doc.text(txt, x + dataColW - 1.5, y + 4.3, { align: 'right' });
          x += dataColW;
        });
        doc.setFont('helvetica', 'bold');
        doc.text(
          formatNumber(r.rowTotal, activeMeasureDef.isCurrency, false),
          x + dataColW - 1.5,
          y + 4.3,
          { align: 'right' }
        );
        doc.setFont('helvetica', 'normal');
        y += rowH;
      });

      // Grand Total Row
      if (y + rowH > pageH - 15) {
        doc.addPage();
        y = 14;
      }
      doc.setFillColor(226, 232, 240);
      doc.rect(margin, y, usableW, rowH + 1, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      doc.text('GRAND TOTAL', margin + 1.5, y + 4.6);

      let gx = margin + rowHeaderW * rowHeaders.length;
      visibleCols.forEach((col) => {
        const val = Number(pivotMatrix.colTotals[col.key] || 0);
        doc.text(
          formatNumber(val, activeMeasureDef.isCurrency, false),
          gx + dataColW - 1.5,
          y + 4.6,
          { align: 'right' }
        );
        gx += dataColW;
      });
      doc.text(
        formatNumber(pivotMatrix.grandTotal, activeMeasureDef.isCurrency, false),
        gx + dataColW - 1.5,
        y + 4.6,
        { align: 'right' }
      );

      // Page numbers
      const pageCount = doc.getNumberOfPages();
      for (let i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.text(
          `Abrar Medical Store — Page ${i} of ${pageCount}`,
          pageW / 2,
          pageH - 5,
          { align: 'center' }
        );
      }

      const safeName = activeReportTitle.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
      doc.save(`AMS_Crosstab_${safeName}_${fromDate}_to_${toDate}.pdf`);
    } finally {
      setExportBusy(null);
    }
  };

  // 3. Export Charts to PNG or PDF
  const handleExportCharts = async (format: 'png' | 'pdf') => {
    setExportBusy(`charts_${format}`);
    const prevTab = activeTab;
    try {
      if (activeTab !== 'charts') {
        setActiveTab('charts');
        await new Promise((r) => setTimeout(r, 250));
      }
      const targetEl = chartsContainerRef.current;
      if (!targetEl) return;

      const canvas = await html2canvas(targetEl, {
        scale: 2,
        backgroundColor: '#ffffff',
        useCORS: true,
      });

      if (format === 'png') {
        const link = document.createElement('a');
        link.download = `AMS_Visual_Analytics_${fromDate}_to_${toDate}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
      } else {
        const doc = new jsPDF({
          orientation: 'landscape',
          unit: 'mm',
          format: 'a4',
        });
        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12);
        doc.text('ABRAR MEDICAL STORE — VISUAL ANALYTICS & CHARTS', 10, 12);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.text(activeFiltersSummaryText, 10, 17);

        const imgData = canvas.toDataURL('image/png');
        const availW = pageW - 20;
        const availH = pageH - 28;
        const imgRatio = canvas.width / canvas.height;
        let renderW = availW;
        let renderH = renderW / imgRatio;
        if (renderH > availH) {
          renderH = availH;
          renderW = renderH * imgRatio;
        }
        doc.addImage(imgData, 'PNG', 10, 21, renderW, renderH);
        doc.save(`AMS_Visual_Analytics_${fromDate}_to_${toDate}.pdf`);
      }
    } finally {
      if (prevTab !== 'charts' && prevTab === 'export') {
        setActiveTab('export');
      }
      setExportBusy(null);
    }
  };

  // 4. Print Crosstab / Charts / Combined Report
  const handlePrintReport = (scope: 'crosstab' | 'charts' | 'combined') => {
    setPrintScope(scope);
    const totalCols = rowDims.length + pivotMatrix.columns.length + 1;
    const isLandscape =
      printOrientation === 'landscape' ||
      (printOrientation === 'auto' && (scope !== 'charts' ? totalCols > 5 : true));

    const styleId = 'ams-crosstab-dynamic-print-style';
    let styleEl = document.getElementById(styleId) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = `
      @media print {
        @page {
          size: A4 ${isLandscape ? 'landscape' : 'portrait'};
          margin: 10mm;
        }
        body * {
          visibility: hidden;
        }
        #ams-crosstab-printable-root,
        #ams-crosstab-printable-root * {
          visibility: visible;
        }
        #ams-crosstab-printable-root {
          position: absolute;
          left: 0;
          top: 0;
          width: 100%;
          background: #ffffff !important;
          color: #000000 !important;
        }
        .no-print {
          display: none !important;
        }
        table {
          page-break-inside: auto;
          border-collapse: collapse !important;
          width: 100% !important;
        }
        tr {
          page-break-inside: avoid;
          page-break-after: auto;
        }
        thead {
          display: table-header-group !important;
        }
        tfoot {
          display: table-footer-group !important;
        }
      }
    `;

    const removeDynamicStyle = () => {
      document.getElementById(styleId)?.remove();
    };
    window.addEventListener('afterprint', removeDynamicStyle, { once: true });

    setTimeout(() => {
      window.print();
      setTimeout(removeDynamicStyle, 3000);
    }, 180);
  };

  // Export Drilldown Transactions to Excel
  const handleExportDrilldownExcel = () => {
    if (!drilldown.transactions.length) return;
    const wb = XLSX.utils.book_new();
    const aoa: any[][] = [
      ['ABRAR MEDICAL STORE — DRILL-DOWN TRANSACTION AUDIT'],
      [drilldown.title],
      [drilldown.subtitle],
      [],
      [
        'Date',
        'Invoice Number',
        'Type',
        'Customer / Supplier',
        'Town',
        'Item Code',
        'Item Name',
        'Quantity',
        'Rate',
        'Discount',
        'Net Amount',
      ],
    ];
    for (const t of drilldown.transactions) {
      aoa.push([
        t.invoice_date,
        t.invoice_number,
        t.tx_type,
        t.customer_name,
        t.town_name,
        t.item_code,
        t.item_name,
        Number(t.quantity || 0),
        Number(t.rate || 0),
        Number(t.discount_amount || 0),
        Number(t.net_amount || 0),
      ]);
    }
    if (drilldown.totals) {
      aoa.push([
        'TOTAL',
        `${drilldown.totals.count} lines`,
        '',
        '',
        '',
        '',
        '',
        Number(drilldown.totals.quantity || 0),
        '',
        Number(drilldown.totals.discount_amount || 0),
        Number(drilldown.totals.net_amount || 0),
      ]);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    XLSX.utils.book_append_sheet(wb, ws, 'Drilldown Transactions');
    XLSX.writeFile(wb, `AMS_Drilldown_${fromDate}_to_${toDate}.xlsx`);
  };

  // Filtered Drilldown rows
  const filteredDrilldownRows = useMemo(() => {
    const q = drilldownSearch.trim().toLowerCase();
    if (!q) return drilldown.transactions;
    return drilldown.transactions.filter(
      (t) =>
        String(t.invoice_number || '').toLowerCase().includes(q) ||
        String(t.customer_name || '').toLowerCase().includes(q) ||
        String(t.town_name || '').toLowerCase().includes(q) ||
        String(t.item_code || '').toLowerCase().includes(q) ||
        String(t.item_name || '').toLowerCase().includes(q)
    );
  }, [drilldown.transactions, drilldownSearch]);

  // Helper to toggle sort on column click
  const handleToggleSort = (colKey: string) => {
    if (sortColumnKey === colKey) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumnKey(colKey);
      setSortDirection(colKey === '__ROW_KEY__' ? 'asc' : 'desc');
    }
  };

  // ============================================================================
  // RENDER CHARTS SECTION (USED IN TAB 2 AND IN COMBINED PRINT)
  // ============================================================================
  const renderVisualAnalyticsSection = () => {
    const months = chartData.monthsChronological;
    const maxMonthlyVal = Math.max(
      ...months.map((m) => (chartAMetric === 'amount' ? m.salesAmount : m.salesQty)),
      1
    );

    const maxPurchaseVsSalesVal = Math.max(
      ...months.map((m) =>
        chartGMetric === 'amount'
          ? Math.max(m.salesAmount, m.purchaseAmount)
          : Math.max(m.salesQty, m.purchaseQty)
      ),
      1
    );

    const maxSalesVsReturnVal = Math.max(
      ...months.map((m) =>
        chartHMetric === 'amount'
          ? Math.max(m.salesAmount, m.salesReturnAmount)
          : Math.max(m.salesQty, m.salesReturnQty)
      ),
      1
    );

    const showA = activeChartId === 'ALL' || activeChartId === 'A_MONTHLY_TREND';
    const showB = activeChartId === 'ALL' || activeChartId === 'B_TOWN_COMPARISON';
    const showC = activeChartId === 'ALL' || activeChartId === 'C_TOP_ITEMS';
    const showD = activeChartId === 'ALL' || activeChartId === 'D_DISTRIBUTION';
    const showE = activeChartId === 'ALL' || activeChartId === 'E_ITEM_MONTHLY';
    const showF = activeChartId === 'ALL' || activeChartId === 'F_TOWN_MONTHLY';
    const showG = activeChartId === 'ALL' || activeChartId === 'G_PURCHASE_VS_SALES';
    const showH = activeChartId === 'ALL' || activeChartId === 'H_SALES_RETURNS';

    return (
      <div
        ref={chartsContainerRef}
        className="space-y-4"
        style={{
          transform: chartZoom !== 100 ? `scale(${chartZoom / 100})` : undefined,
          transformOrigin: 'top left',
        }}
      >
        {/* Interactive Chart Controls Toolbar */}
        <div className="no-print bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2 shadow-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'ALL', label: 'All 8 Analytics Charts' },
              { id: 'A_MONTHLY_TREND', label: 'A. Monthly Trend' },
              { id: 'B_TOWN_COMPARISON', label: 'B. Town Comparison' },
              { id: 'C_TOP_ITEMS', label: 'C. Top Items' },
              { id: 'D_DISTRIBUTION', label: 'D. Sales Distribution' },
              { id: 'E_ITEM_MONTHLY', label: 'E. Item Monthly' },
              { id: 'F_TOWN_MONTHLY', label: 'F. Town Monthly' },
              { id: 'G_PURCHASE_VS_SALES', label: 'G. Purchase vs Sales' },
              { id: 'H_SALES_RETURNS', label: 'H. Sales & Returns' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveChartId(tab.id as any)}
                className={`px-2.5 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                  activeChartId === tab.id
                    ? 'bg-emerald-700 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer bg-slate-50 px-2.5 py-1.5 rounded-md border border-slate-200">
              <input
                type="checkbox"
                checked={showChartDataLabels}
                onChange={(e) => setShowChartDataLabels(e.target.checked)}
                className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
              />
              Show Data Labels
            </label>
            <div className="flex items-center border border-slate-200 rounded-md bg-slate-50 overflow-hidden">
              <button
                type="button"
                onClick={() => setChartZoom((z) => Math.max(75, z - 15))}
                className="p-1.5 text-slate-600 hover:bg-slate-200"
                title="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="px-2 text-xs font-mono font-semibold text-slate-700">
                {chartZoom}%
              </span>
              <button
                type="button"
                onClick={() => setChartZoom((z) => Math.min(145, z + 15))}
                className="p-1.5 text-slate-600 hover:bg-slate-200"
                title="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              {chartZoom !== 100 && (
                <button
                  type="button"
                  onClick={() => setChartZoom(100)}
                  className="px-2 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 border-l border-slate-200"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Live Hover Tooltip Banner */}
        {hoveredTooltip && (
          <div className="no-print bg-slate-900 text-white px-3.5 py-2 rounded-lg flex items-center justify-between text-xs shadow-md">
            <div className="flex items-center gap-3">
              <span className="font-bold text-emerald-400">{hoveredTooltip.title}</span>
              <span className="font-mono font-semibold">{hoveredTooltip.valueLabel}</span>
              {hoveredTooltip.percentLabel && (
                <span className="bg-emerald-800/70 text-emerald-200 px-2 py-0.5 rounded font-mono">
                  {hoveredTooltip.percentLabel}
                </span>
              )}
            </div>
            <span className="text-slate-300 text-[11px]">
              {hoveredTooltip.subtitle || 'Click element to open Drill-Down transactions'}
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* ================================================================
              CHART A: MONTHLY SALES TREND
              ================================================================ */}
          {showA && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs flex flex-col justify-between">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                      <TrendingUp className="w-4 h-4 text-emerald-600" />
                      A. Monthly Sales Trend
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Click any month point or bar to drill down into monthly invoices
                    </p>
                  </div>
                  <div className="no-print flex items-center gap-1.5">
                    <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                      <button
                        type="button"
                        onClick={() => setChartAMetric('amount')}
                        className={`px-2 py-1 font-semibold ${
                          chartAMetric === 'amount'
                            ? 'bg-emerald-700 text-white'
                            : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        Sales Amount
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartAMetric('qty')}
                        className={`px-2 py-1 font-semibold ${
                          chartAMetric === 'qty'
                            ? 'bg-emerald-700 text-white'
                            : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        Sales Qty
                      </button>
                    </div>
                    <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                      <button
                        type="button"
                        onClick={() => setChartAMode('line')}
                        className={`px-2 py-1 font-semibold ${
                          chartAMode === 'line'
                            ? 'bg-slate-800 text-white'
                            : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        Line
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartAMode('bar')}
                        className={`px-2 py-1 font-semibold ${
                          chartAMode === 'bar'
                            ? 'bg-slate-800 text-white'
                            : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        Bar
                      </button>
                    </div>
                  </div>
                </div>

                {/* Period Comparison Badge */}
                {comparePreviousPeriod && previousPeriod?.summary && (
                  <div className="mb-3 bg-slate-50 border border-slate-200 rounded-md px-3 py-1.5 flex items-center justify-between text-xs">
                    <span className="text-slate-600">
                      Previous Period ({previousPeriod.fromDate} to {previousPeriod.toDate}):
                    </span>
                    <span className="font-mono font-bold text-slate-800">
                      {chartAMetric === 'amount'
                        ? `Rs. ${formatNumber(previousPeriod.summary.net_sales_amount, true, false)}`
                        : `${formatNumber(previousPeriod.summary.sales_qty, false, false)} units`}
                    </span>
                  </div>
                )}

                {months.length === 0 ? (
                  <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                    No monthly sales data for selected filters
                  </div>
                ) : chartAMode === 'bar' ? (
                  <div className="h-60 flex items-end gap-2 pt-6 pb-2 px-2 overflow-x-auto border-b border-slate-200">
                    {months.map((m) => {
                      const val = chartAMetric === 'amount' ? m.salesAmount : m.salesQty;
                      const heightPct = Math.max(4, Math.round((Math.max(val, 0) / maxMonthlyVal) * 100));
                      return (
                        <div
                          key={m.month}
                          onClick={() =>
                            openDrilldown(
                              `Monthly Sales Drill-Down — ${m.label}`,
                              `All transactions in ${m.label}`,
                              { drill_month: m.month }
                            )
                          }
                          onMouseEnter={() =>
                            setHoveredTooltip({
                              title: `Month: ${m.label}`,
                              valueLabel:
                                chartAMetric === 'amount'
                                  ? `Rs. ${formatNumber(m.salesAmount, true, false)}`
                                  : `${formatNumber(m.salesQty, false, false)} Units`,
                            })
                          }
                          onMouseLeave={() => setHoveredTooltip(null)}
                          className="flex-1 min-w-[48px] flex flex-col items-center justify-end h-full group cursor-pointer"
                        >
                          {showChartDataLabels && (
                            <span className="text-[10px] font-mono font-semibold text-slate-700 mb-1 truncate max-w-[68px]">
                              {formatNumber(val, false, false)}
                            </span>
                          )}
                          <div
                            style={{ height: `${heightPct}%` }}
                            className="w-full max-w-[40px] bg-emerald-600 group-hover:bg-emerald-500 rounded-t transition-all shadow-2xs"
                          />
                          <span className="text-[10px] font-medium text-slate-600 mt-1.5 whitespace-nowrap">
                            {m.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  /* SVG Line Chart */
                  <div className="h-60 w-full overflow-x-auto">
                    <svg viewBox="0 0 600 220" className="w-full h-full overflow-visible">
                      {/* Horizontal grid lines */}
                      {[0, 0.25, 0.5, 0.75, 1].map((t, idx) => {
                        const y = 180 - t * 145;
                        return (
                          <g key={idx}>
                            <line
                              x1={45}
                              y1={y}
                              x2={580}
                              y2={y}
                              stroke="#e2e8f0"
                              strokeDasharray="3 3"
                            />
                            <text
                              x={40}
                              y={y + 3}
                              textAnchor="end"
                              className="text-[9px] fill-slate-400 font-mono"
                            >
                              {formatNumber(maxMonthlyVal * t, false, false)}
                            </text>
                          </g>
                        );
                      })}
                      {/* Polyline */}
                      {(() => {
                        const pts = months.map((m, idx) => {
                          const val = chartAMetric === 'amount' ? m.salesAmount : m.salesQty;
                          const x =
                            months.length === 1
                              ? 310
                              : 65 + (idx / (months.length - 1)) * 495;
                          const y = 180 - (Math.max(val, 0) / maxMonthlyVal) * 145;
                          return { x, y, m, val };
                        });
                        const polyStr = pts.map((p) => `${p.x},${p.y}`).join(' ');
                        return (
                          <>
                            <polyline
                              fill="none"
                              stroke="#059669"
                              strokeWidth="2.5"
                              points={polyStr}
                            />
                            {pts.map((p) => (
                              <g
                                key={p.m.month}
                                className="cursor-pointer"
                                onClick={() =>
                                  openDrilldown(
                                    `Monthly Sales Drill-Down — ${p.m.label}`,
                                    `All transactions in ${p.m.label}`,
                                    { drill_month: p.m.month }
                                  )
                                }
                                onMouseEnter={() =>
                                  setHoveredTooltip({
                                    title: `Month: ${p.m.label}`,
                                    valueLabel:
                                      chartAMetric === 'amount'
                                        ? `Rs. ${formatNumber(p.m.salesAmount, true, false)}`
                                        : `${formatNumber(p.m.salesQty, false, false)} Units`,
                                  })
                                }
                                onMouseLeave={() => setHoveredTooltip(null)}
                              >
                                <circle
                                  cx={p.x}
                                  cy={p.y}
                                  r={5}
                                  className="fill-emerald-600 stroke-white stroke-2 hover:r-6"
                                />
                                {showChartDataLabels && (
                                  <text
                                    x={p.x}
                                    y={p.y - 9}
                                    textAnchor="middle"
                                    className="text-[9px] font-mono font-bold fill-slate-700"
                                  >
                                    {formatNumber(p.val, false, false)}
                                  </text>
                                )}
                                <text
                                  x={p.x}
                                  y={198}
                                  textAnchor="middle"
                                  className="text-[9px] fill-slate-600 font-medium"
                                >
                                  {p.m.label}
                                </text>
                              </g>
                            ))}
                          </>
                        );
                      })()}
                    </svg>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================================================================
              CHART B: TOWN-WISE SALES COMPARISON
              ================================================================ */}
          {showB && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <MapPin className="w-4 h-4 text-sky-600" />
                    B. Town-wise Sales Comparison
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Horizontal bar ranking — click any town bar to view town transactions
                  </p>
                </div>
                <div className="no-print flex items-center gap-1.5">
                  <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                    <button
                      type="button"
                      onClick={() => setChartBMetric('amount')}
                      className={`px-2 py-1 font-semibold ${
                        chartBMetric === 'amount'
                          ? 'bg-sky-700 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      Amount
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartBMetric('qty')}
                      className={`px-2 py-1 font-semibold ${
                        chartBMetric === 'qty'
                          ? 'bg-sky-700 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      Qty
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setChartBSort((s) => (s === 'desc' ? 'asc' : 'desc'))}
                    className="px-2 py-1 text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md flex items-center gap-1"
                  >
                    <ArrowUpDown className="w-3 h-3" />
                    {chartBSort === 'desc' ? 'High → Low' : 'Low → High'}
                  </button>
                </div>
              </div>

              {chartData.townsSorted.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                  No town sales found
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {(() => {
                    const maxTownVal = Math.max(
                      ...chartData.townsSorted.map((t) =>
                        chartBMetric === 'amount' ? t.salesAmount : t.salesQty
                      ),
                      1
                    );
                    const totalTownVal = chartData.townsSorted.reduce(
                      (acc, t) => acc + (chartBMetric === 'amount' ? t.salesAmount : t.salesQty),
                      0
                    );
                    return chartData.townsSorted.map((t, idx) => {
                      const val = chartBMetric === 'amount' ? t.salesAmount : t.salesQty;
                      const widthPct = Math.max(3, Math.round((Math.max(val, 0) / maxTownVal) * 100));
                      const sharePct = totalTownVal > 0 ? ((val / totalTownVal) * 100).toFixed(1) : '0.0';
                      return (
                        <div
                          key={t.town}
                          onClick={() =>
                            openDrilldown(
                              `Town Sales Drill-Down — ${t.town}`,
                              `All transactions for town: ${t.town}`,
                              { drill_town: t.town }
                            )
                          }
                          onMouseEnter={() =>
                            setHoveredTooltip({
                              title: `Town: ${t.town}`,
                              valueLabel:
                                chartBMetric === 'amount'
                                  ? `Rs. ${formatNumber(t.salesAmount, true, false)}`
                                  : `${formatNumber(t.salesQty, false, false)} Units`,
                              percentLabel: `${sharePct}% of total`,
                            })
                          }
                          onMouseLeave={() => setHoveredTooltip(null)}
                          className="group cursor-pointer"
                        >
                          <div className="flex items-center justify-between text-xs mb-0.5">
                            <span className="font-semibold text-slate-800 truncate max-w-[55%]">
                              {idx + 1}. {t.town}
                            </span>
                            <span className="font-mono text-slate-700 font-semibold">
                              {chartBMetric === 'amount' ? 'Rs. ' : ''}
                              {formatNumber(val, chartBMetric === 'amount', false)}
                              {showChartDataLabels && (
                                <span className="text-slate-400 ml-1.5">({sharePct}%)</span>
                              )}
                            </span>
                          </div>
                          <div className="w-full h-3 bg-slate-100 rounded-sm overflow-hidden">
                            <div
                              style={{ width: `${widthPct}%` }}
                              className="h-full bg-sky-600 group-hover:bg-sky-500 transition-all"
                            />
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </div>
          )}

          {/* ================================================================
              CHART C: TOP SELLING ITEMS (TOP 10 / 20 / 50)
              ================================================================ */}
          {showC && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <Package className="w-4 h-4 text-violet-600" />
                    C. Top Selling Items (Top {chartCTopN})
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Click any item bar to inspect contributing invoices
                  </p>
                </div>
                <div className="no-print flex items-center gap-1.5">
                  <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                    {([10, 20, 50] as const).map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setChartCTopN(n)}
                        className={`px-2 py-1 font-semibold ${
                          chartCTopN === n
                            ? 'bg-violet-700 text-white'
                            : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        Top {n}
                      </button>
                    ))}
                  </div>
                  <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                    <button
                      type="button"
                      onClick={() => setChartCRankBy('amount')}
                      className={`px-2 py-1 font-semibold ${
                        chartCRankBy === 'amount'
                          ? 'bg-slate-800 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      By Amount
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartCRankBy('qty')}
                      className={`px-2 py-1 font-semibold ${
                        chartCRankBy === 'qty'
                          ? 'bg-slate-800 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      By Qty
                    </button>
                  </div>
                </div>
              </div>

              {chartData.topItems.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                  No item sales found
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {(() => {
                    const maxItemVal = Math.max(
                      ...chartData.topItems.map((i) =>
                        chartCRankBy === 'amount' ? i.salesAmount : i.salesQty
                      ),
                      1
                    );
                    return chartData.topItems.map((it, idx) => {
                      const val = chartCRankBy === 'amount' ? it.salesAmount : it.salesQty;
                      const widthPct = Math.max(3, Math.round((Math.max(val, 0) / maxItemVal) * 100));
                      return (
                        <div
                          key={it.item}
                          onClick={() =>
                            openDrilldown(
                              `Item Sales Drill-Down — ${it.item}`,
                              `All transactions for item: ${it.item}`,
                              it.itemCode
                                ? { drill_item_code: it.itemCode }
                                : { drill_item: it.item }
                            )
                          }
                          onMouseEnter={() =>
                            setHoveredTooltip({
                              title: it.item,
                              valueLabel: `Rs. ${formatNumber(it.salesAmount, true, false)} (${formatNumber(it.salesQty, false, false)} units)`,
                            })
                          }
                          onMouseLeave={() => setHoveredTooltip(null)}
                          className="group cursor-pointer"
                        >
                          <div className="flex items-center justify-between text-xs mb-0.5">
                            <span className="font-semibold text-slate-800 truncate max-w-[60%]">
                              #{idx + 1} {it.item}
                            </span>
                            <span className="font-mono text-slate-700 font-semibold">
                              {chartCRankBy === 'amount'
                                ? `Rs. ${formatNumber(it.salesAmount, true, false)}`
                                : `${formatNumber(it.salesQty, false, false)} units`}
                            </span>
                          </div>
                          <div className="w-full h-2.5 bg-slate-100 rounded-sm overflow-hidden">
                            <div
                              style={{ width: `${widthPct}%` }}
                              className="h-full bg-violet-600 group-hover:bg-violet-500 transition-all"
                            />
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </div>
          )}

          {/* ================================================================
              CHART D: SALES DISTRIBUTION (DONUT / PIE)
              ================================================================ */}
          {showD && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <PieChartIcon className="w-4 h-4 text-amber-600" />
                    D. Sales Distribution (%)
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Click any slice or legend item to drill down
                  </p>
                </div>
                <div className="no-print flex items-center gap-1.5">
                  <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                    <button
                      type="button"
                      onClick={() => setChartDDimension('town')}
                      className={`px-2 py-1 font-semibold ${
                        chartDDimension === 'town'
                          ? 'bg-amber-600 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      By Town %
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartDDimension('category')}
                      className={`px-2 py-1 font-semibold ${
                        chartDDimension === 'category'
                          ? 'bg-amber-600 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      By Category %
                    </button>
                  </div>
                  <div className="inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                    <button
                      type="button"
                      onClick={() => setChartDType('donut')}
                      className={`px-2 py-1 font-semibold ${
                        chartDType === 'donut'
                          ? 'bg-slate-800 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      Donut
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartDType('pie')}
                      className={`px-2 py-1 font-semibold ${
                        chartDType === 'pie'
                          ? 'bg-slate-800 text-white'
                          : 'bg-slate-50 text-slate-700'
                      }`}
                    >
                      Pie
                    </button>
                  </div>
                </div>
              </div>

              {chartData.distributionSlices.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                  No positive sales distribution data
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                  <div className="flex justify-center">
                    <svg viewBox="-100 -100 200 200" className="w-48 h-48">
                      {(() => {
                        let cumulativeAngle = -Math.PI / 2;
                        return chartData.distributionSlices.map((slice) => {
                          const sliceAngle = (slice.percent / 100) * Math.PI * 2;
                          const startAngle = cumulativeAngle;
                          const endAngle = cumulativeAngle + sliceAngle;
                          cumulativeAngle = endAngle;

                          const r = 86;
                          const x1 = r * Math.cos(startAngle);
                          const y1 = r * Math.sin(startAngle);
                          const x2 = r * Math.cos(endAngle);
                          const y2 = r * Math.sin(endAngle);
                          const largeArc = sliceAngle > Math.PI ? 1 : 0;

                          const pathD =
                            chartData.distributionSlices.length === 1
                              ? `M 0 -${r} A ${r} ${r} 0 1 1 -0.01 -${r} Z`
                              : `M 0 0 L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;

                          return (
                            <path
                              key={slice.name}
                              d={pathD}
                              fill={slice.color}
                              stroke="#ffffff"
                              strokeWidth="1.5"
                              className="cursor-pointer hover:opacity-85 transition-opacity"
                              onClick={() =>
                                openDrilldown(
                                  `Distribution Drill-Down — ${slice.name}`,
                                  `${slice.percent.toFixed(1)}% share of Net Sales`,
                                  { [slice.drillKey]: slice.name }
                                )
                              }
                              onMouseEnter={() =>
                                setHoveredTooltip({
                                  title: slice.name,
                                  valueLabel: `Rs. ${formatNumber(slice.value, true, false)}`,
                                  percentLabel: `${slice.percent.toFixed(2)}%`,
                                })
                              }
                              onMouseLeave={() => setHoveredTooltip(null)}
                            />
                          );
                        });
                      })()}
                      {chartDType === 'donut' && (
                        <>
                          <circle cx="0" cy="0" r="46" fill="#ffffff" />
                          <text
                            x="0"
                            y="-4"
                            textAnchor="middle"
                            className="text-[8px] font-bold fill-slate-500"
                          >
                            TOTAL SALES
                          </text>
                          <text
                            x="0"
                            y="10"
                            textAnchor="middle"
                            className="text-[9px] font-mono font-bold fill-slate-900"
                          >
                            {formatNumber(chartData.totalDistValue, false, false)}
                          </text>
                        </>
                      )}
                    </svg>
                  </div>

                  <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                    {chartData.distributionSlices.map((slice) => (
                      <div
                        key={slice.name}
                        onClick={() =>
                          openDrilldown(
                            `Distribution Drill-Down — ${slice.name}`,
                            `${slice.percent.toFixed(1)}% share of Net Sales`,
                            { [slice.drillKey]: slice.name }
                          )
                        }
                        className="flex items-center justify-between text-xs px-2 py-1 rounded hover:bg-slate-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2 truncate max-w-[55%]">
                          <span
                            className="w-2.5 h-2.5 rounded-xs shrink-0"
                            style={{ backgroundColor: slice.color }}
                          />
                          <span className="font-medium text-slate-800 truncate">{slice.name}</span>
                        </div>
                        <div className="font-mono text-right">
                          <span className="font-semibold text-slate-900">
                            {slice.percent.toFixed(1)}%
                          </span>
                          <span className="text-slate-500 ml-1.5 text-[11px]">
                            ({formatNumber(slice.value, false, false)})
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ================================================================
              CHART E: ITEM-WISE MONTHLY COMPARISON
              ================================================================ */}
          {showE && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-2 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <Activity className="w-4 h-4 text-teal-600" />
                    E. Item-wise Monthly Comparison
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Compare selected items across months — click any bar/point to drill down
                  </p>
                </div>
                <div className="no-print inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setChartEType('line')}
                    className={`px-2 py-1 font-semibold ${
                      chartEType === 'line'
                        ? 'bg-teal-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Multi-Series Line
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartEType('bar')}
                    className={`px-2 py-1 font-semibold ${
                      chartEType === 'bar'
                        ? 'bg-teal-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Grouped Bar
                  </button>
                </div>
              </div>

              {/* Multi-item quick selector */}
              <div className="no-print flex flex-wrap items-center gap-1 mb-3 max-h-16 overflow-y-auto p-1 bg-slate-50 rounded border border-slate-200">
                {chartData.allRankedItems.slice(0, 12).map((itemKey, idx) => {
                  const active = chartESelectedItems.includes(itemKey);
                  return (
                    <button
                      key={itemKey}
                      type="button"
                      onClick={() => {
                        setChartESelectedItems((prev) =>
                          prev.includes(itemKey)
                            ? prev.filter((x) => x !== itemKey)
                            : [...prev.slice(-4), itemKey]
                        );
                      }}
                      className={`px-2 py-0.5 text-[11px] rounded font-medium truncate max-w-[160px] border ${
                        active
                          ? 'bg-teal-700 text-white border-teal-800'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {idx + 1}. {itemKey}
                    </button>
                  );
                })}
              </div>

              {months.length === 0 || chartESelectedItems.length === 0 ? (
                <div className="h-52 flex items-center justify-center text-xs text-slate-400">
                  Select one or more items above to compare monthly trends
                </div>
              ) : (
                <div className="h-56 flex items-end gap-3 pt-4 pb-2 px-2 overflow-x-auto border-b border-slate-200">
                  {(() => {
                    let maxVal = 1;
                    for (const itKey of chartESelectedItems) {
                      const mMap = chartData.itemMonthMap.get(itKey);
                      if (mMap) {
                        for (const v of mMap.values()) {
                          if (v > maxVal) maxVal = v;
                        }
                      }
                    }
                    return months.map((m) => (
                      <div
                        key={m.month}
                        className="flex-1 min-w-[75px] flex flex-col items-center justify-end h-full"
                      >
                        <div className="flex items-end justify-center gap-1 w-full h-full">
                          {chartESelectedItems.map((itKey, sIdx) => {
                            const val = chartData.itemMonthMap.get(itKey)?.get(m.month) || 0;
                            const hPct = Math.max(3, Math.round((Math.max(val, 0) / maxVal) * 100));
                            const color = CHART_COLORS[sIdx % CHART_COLORS.length];
                            return (
                              <div
                                key={itKey}
                                onClick={() =>
                                  openDrilldown(
                                    `Item Monthly Drill-Down`,
                                    `${itKey} in ${m.label}`,
                                    { drill_item: itKey, drill_month: m.month }
                                  )
                                }
                                onMouseEnter={() =>
                                  setHoveredTooltip({
                                    title: `${itKey} (${m.label})`,
                                    valueLabel: `Rs. ${formatNumber(val, true, false)}`,
                                  })
                                }
                                onMouseLeave={() => setHoveredTooltip(null)}
                                style={{ height: `${hPct}%`, backgroundColor: color }}
                                className="flex-1 max-w-[16px] rounded-t cursor-pointer hover:opacity-80 transition-all"
                              />
                            );
                          })}
                        </div>
                        <span className="text-[10px] font-medium text-slate-600 mt-1.5 whitespace-nowrap">
                          {m.label}
                        </span>
                      </div>
                    ));
                  })()}
                </div>
              )}

              {/* Legend */}
              <div className="flex flex-wrap items-center gap-3 mt-2">
                {chartESelectedItems.map((itKey, sIdx) => (
                  <div key={itKey} className="flex items-center gap-1.5 text-[11px] text-slate-700">
                    <span
                      className="w-2.5 h-2.5 rounded-xs"
                      style={{ backgroundColor: CHART_COLORS[sIdx % CHART_COLORS.length] }}
                    />
                    <span className="truncate max-w-[150px] font-medium">{itKey}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ================================================================
              CHART F: TOWN-WISE MONTHLY COMPARISON
              ================================================================ */}
          {showF && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-2 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <MapPin className="w-4 h-4 text-indigo-600" />
                    F. Town-wise Monthly Comparison
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Compare multiple towns across months — click any bar to drill down
                  </p>
                </div>
                <div className="no-print inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setChartFType('bar')}
                    className={`px-2 py-1 font-semibold ${
                      chartFType === 'bar'
                        ? 'bg-indigo-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Grouped Bar
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartFType('line')}
                    className={`px-2 py-1 font-semibold ${
                      chartFType === 'line'
                        ? 'bg-indigo-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Multi-Series
                  </button>
                </div>
              </div>

              {/* Multi-town selector */}
              <div className="no-print flex flex-wrap items-center gap-1 mb-3 max-h-16 overflow-y-auto p-1 bg-slate-50 rounded border border-slate-200">
                {chartData.allRankedTowns.slice(0, 12).map((townKey) => {
                  const active = chartFSelectedTowns.includes(townKey);
                  return (
                    <button
                      key={townKey}
                      type="button"
                      onClick={() => {
                        setChartFSelectedTowns((prev) =>
                          prev.includes(townKey)
                            ? prev.filter((x) => x !== townKey)
                            : [...prev.slice(-4), townKey]
                        );
                      }}
                      className={`px-2 py-0.5 text-[11px] rounded font-medium border ${
                        active
                          ? 'bg-indigo-700 text-white border-indigo-800'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {townKey}
                    </button>
                  );
                })}
              </div>

              {months.length === 0 || chartFSelectedTowns.length === 0 ? (
                <div className="h-52 flex items-center justify-center text-xs text-slate-400">
                  Select one or more towns above to compare monthly trends
                </div>
              ) : (
                <div className="h-56 flex items-end gap-3 pt-4 pb-2 px-2 overflow-x-auto border-b border-slate-200">
                  {(() => {
                    let maxVal = 1;
                    for (const tKey of chartFSelectedTowns) {
                      const mMap = chartData.townMonthMap.get(tKey);
                      if (mMap) {
                        for (const v of mMap.values()) {
                          if (v > maxVal) maxVal = v;
                        }
                      }
                    }
                    return months.map((m) => (
                      <div
                        key={m.month}
                        className="flex-1 min-w-[75px] flex flex-col items-center justify-end h-full"
                      >
                        <div className="flex items-end justify-center gap-1 w-full h-full">
                          {chartFSelectedTowns.map((tKey, sIdx) => {
                            const val = chartData.townMonthMap.get(tKey)?.get(m.month) || 0;
                            const hPct = Math.max(3, Math.round((Math.max(val, 0) / maxVal) * 100));
                            const color = CHART_COLORS[(sIdx + 2) % CHART_COLORS.length];
                            return (
                              <div
                                key={tKey}
                                onClick={() =>
                                  openDrilldown(
                                    `Town Monthly Drill-Down`,
                                    `${tKey} in ${m.label}`,
                                    { drill_town: tKey, drill_month: m.month }
                                  )
                                }
                                onMouseEnter={() =>
                                  setHoveredTooltip({
                                    title: `${tKey} (${m.label})`,
                                    valueLabel: `Rs. ${formatNumber(val, true, false)}`,
                                  })
                                }
                                onMouseLeave={() => setHoveredTooltip(null)}
                                style={{ height: `${hPct}%`, backgroundColor: color }}
                                className="flex-1 max-w-[16px] rounded-t cursor-pointer hover:opacity-80 transition-all"
                              />
                            );
                          })}
                        </div>
                        <span className="text-[10px] font-medium text-slate-600 mt-1.5 whitespace-nowrap">
                          {m.label}
                        </span>
                      </div>
                    ));
                  })()}
                </div>
              )}

              {/* Legend */}
              <div className="flex flex-wrap items-center gap-3 mt-2">
                {chartFSelectedTowns.map((tKey, sIdx) => (
                  <div key={tKey} className="flex items-center gap-1.5 text-[11px] text-slate-700">
                    <span
                      className="w-2.5 h-2.5 rounded-xs"
                      style={{ backgroundColor: CHART_COLORS[(sIdx + 2) % CHART_COLORS.length] }}
                    />
                    <span className="font-medium">{tKey}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ================================================================
              CHART G: PURCHASE VS SALES
              ================================================================ */}
          {showG && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <BarChart3 className="w-4 h-4 text-emerald-700" />
                    G. Monthly Purchase vs Sales Comparison
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Side-by-side Procurement vs Revenue — click any bar to drill down
                  </p>
                </div>
                <div className="no-print inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setChartGMetric('amount')}
                    className={`px-2 py-1 font-semibold ${
                      chartGMetric === 'amount'
                        ? 'bg-emerald-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Amount (Rs.)
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartGMetric('qty')}
                    className={`px-2 py-1 font-semibold ${
                      chartGMetric === 'qty'
                        ? 'bg-emerald-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Quantity
                  </button>
                </div>
              </div>

              {months.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                  No purchase or sales activity for selected period
                </div>
              ) : (
                <>
                  <div className="h-56 flex items-end gap-3 pt-4 pb-2 px-2 overflow-x-auto border-b border-slate-200">
                    {months.map((m) => {
                      const sVal = chartGMetric === 'amount' ? m.salesAmount : m.salesQty;
                      const pVal = chartGMetric === 'amount' ? m.purchaseAmount : m.purchaseQty;
                      const sPct = Math.max(3, Math.round((Math.max(sVal, 0) / maxPurchaseVsSalesVal) * 100));
                      const pPct = Math.max(3, Math.round((Math.max(pVal, 0) / maxPurchaseVsSalesVal) * 100));
                      return (
                        <div
                          key={m.month}
                          className="flex-1 min-w-[64px] flex flex-col items-center justify-end h-full"
                        >
                          <div className="flex items-end justify-center gap-1.5 w-full h-full">
                            <div
                              onClick={() =>
                                openDrilldown(
                                  `Purchase Drill-Down — ${m.label}`,
                                  `All Purchase bills in ${m.label}`,
                                  { drill_month: m.month, drill_tx_type: 'PURCHASE' }
                                )
                              }
                              onMouseEnter={() =>
                                setHoveredTooltip({
                                  title: `Purchases (${m.label})`,
                                  valueLabel:
                                    chartGMetric === 'amount'
                                      ? `Rs. ${formatNumber(pVal, true, false)}`
                                      : `${formatNumber(pVal, false, false)} units`,
                                })
                              }
                              onMouseLeave={() => setHoveredTooltip(null)}
                              style={{ height: `${pPct}%` }}
                              className="w-4 bg-amber-500 hover:bg-amber-400 rounded-t cursor-pointer transition-all"
                            />
                            <div
                              onClick={() =>
                                openDrilldown(
                                  `Sales Drill-Down — ${m.label}`,
                                  `All Sales invoices in ${m.label}`,
                                  { drill_month: m.month, drill_tx_type: 'SALE' }
                                )
                              }
                              onMouseEnter={() =>
                                setHoveredTooltip({
                                  title: `Sales (${m.label})`,
                                  valueLabel:
                                    chartGMetric === 'amount'
                                      ? `Rs. ${formatNumber(sVal, true, false)}`
                                      : `${formatNumber(sVal, false, false)} units`,
                                })
                              }
                              onMouseLeave={() => setHoveredTooltip(null)}
                              style={{ height: `${sPct}%` }}
                              className="w-4 bg-emerald-600 hover:bg-emerald-500 rounded-t cursor-pointer transition-all"
                            />
                          </div>
                          <span className="text-[10px] font-medium text-slate-600 mt-1.5 whitespace-nowrap">
                            {m.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between text-xs mt-2 pt-1">
                    <div className="flex items-center gap-4">
                      <span className="flex items-center gap-1.5 font-medium text-slate-700">
                        <span className="w-3 h-3 rounded-xs bg-amber-500" />
                        Purchases ({chartGMetric === 'amount' ? `Rs. ${formatNumber(summary.purchase_amount, true, false)}` : `${formatNumber(summary.purchase_qty, false, false)} units`})
                      </span>
                      <span className="flex items-center gap-1.5 font-medium text-slate-700">
                        <span className="w-3 h-3 rounded-xs bg-emerald-600" />
                        Net Sales ({chartGMetric === 'amount' ? `Rs. ${formatNumber(summary.net_sales_amount, true, false)}` : `${formatNumber(summary.sales_qty, false, false)} units`})
                      </span>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {/* ================================================================
              CHART H: SALES AND RETURNS ANALYSIS
              ================================================================ */}
          {showH && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <RotateCcw className="w-4 h-4 text-rose-600" />
                    H. Sales & Returns Analysis
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Gross Sales vs Sales Returns trend — click any bar to inspect invoices/returns
                  </p>
                </div>
                <div className="no-print inline-flex rounded-md border border-slate-200 overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setChartHMetric('amount')}
                    className={`px-2 py-1 font-semibold ${
                      chartHMetric === 'amount'
                        ? 'bg-rose-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Amount (Rs.)
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartHMetric('qty')}
                    className={`px-2 py-1 font-semibold ${
                      chartHMetric === 'qty'
                        ? 'bg-rose-700 text-white'
                        : 'bg-slate-50 text-slate-700'
                    }`}
                  >
                    Quantity
                  </button>
                </div>
              </div>

              {months.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-400">
                  No sales or return records found
                </div>
              ) : (
                <>
                  <div className="h-56 flex items-end gap-3 pt-4 pb-2 px-2 overflow-x-auto border-b border-slate-200">
                    {months.map((m) => {
                      const sVal = chartHMetric === 'amount' ? m.salesAmount : m.salesQty;
                      const rVal = chartHMetric === 'amount' ? m.salesReturnAmount : m.salesReturnQty;
                      const sPct = Math.max(3, Math.round((Math.max(sVal, 0) / maxSalesVsReturnVal) * 100));
                      const rPct = Math.max(3, Math.round((Math.max(rVal, 0) / maxSalesVsReturnVal) * 100));
                      return (
                        <div
                          key={m.month}
                          className="flex-1 min-w-[64px] flex flex-col items-center justify-end h-full"
                        >
                          <div className="flex items-end justify-center gap-1.5 w-full h-full">
                            <div
                              onClick={() =>
                                openDrilldown(
                                  `Sales Drill-Down — ${m.label}`,
                                  `Sales invoices in ${m.label}`,
                                  { drill_month: m.month, drill_tx_type: 'SALE' }
                                )
                              }
                              onMouseEnter={() =>
                                setHoveredTooltip({
                                  title: `Sales (${m.label})`,
                                  valueLabel:
                                    chartHMetric === 'amount'
                                      ? `Rs. ${formatNumber(sVal, true, false)}`
                                      : `${formatNumber(sVal, false, false)} units`,
                                })
                              }
                              onMouseLeave={() => setHoveredTooltip(null)}
                              style={{ height: `${sPct}%` }}
                              className="w-4 bg-sky-600 hover:bg-sky-500 rounded-t cursor-pointer transition-all"
                            />
                            <div
                              onClick={() =>
                                openDrilldown(
                                  `Sales Returns Drill-Down — ${m.label}`,
                                  `Customer returns in ${m.label}`,
                                  { drill_month: m.month, drill_tx_type: 'SALE_RETURN' }
                                )
                              }
                              onMouseEnter={() =>
                                setHoveredTooltip({
                                  title: `Sales Returns (${m.label})`,
                                  valueLabel:
                                    chartHMetric === 'amount'
                                      ? `Rs. ${formatNumber(rVal, true, false)}`
                                      : `${formatNumber(rVal, false, false)} units`,
                                })
                              }
                              onMouseLeave={() => setHoveredTooltip(null)}
                              style={{ height: `${rPct}%` }}
                              className="w-4 bg-rose-600 hover:bg-rose-500 rounded-t cursor-pointer transition-all"
                            />
                          </div>
                          <span className="text-[10px] font-medium text-slate-600 mt-1.5 whitespace-nowrap">
                            {m.label}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between text-xs mt-2 pt-1">
                    <div className="flex items-center gap-4">
                      <span className="flex items-center gap-1.5 font-medium text-slate-700">
                        <span className="w-3 h-3 rounded-xs bg-sky-600" />
                        Sales ({chartHMetric === 'amount' ? `Rs. ${formatNumber(summary.gross_sales_amount, true, false)}` : `${formatNumber(summary.sales_qty, false, false)} units`})
                      </span>
                      <span className="flex items-center gap-1.5 font-medium text-slate-700">
                        <span className="w-3 h-3 rounded-xs bg-rose-600" />
                        Sales Returns ({chartHMetric === 'amount' ? `Rs. ${formatNumber(summary.sales_return_amount, true, false)}` : `${formatNumber(summary.sales_return_qty, false, false)} units`})
                      </span>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  // ============================================================================
  // RENDER CROSSTAB MATRIX TABLE (USED IN TAB 1 AND PRINT)
  // ============================================================================
  const renderCrosstabMatrixTable = (forPrint = false) => {
    const visibleDisplayRows = forPrint
      ? pivotMatrix.displayRows
      : rowLimit > 0
      ? pivotMatrix.displayRows.slice(0, rowLimit)
      : pivotMatrix.displayRows;

    return (
      <div className="bg-white border border-slate-300 rounded-lg shadow-xs overflow-hidden">
        {/* Matrix Header Strip */}
        <div className="bg-slate-900 text-white px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                {activeReportTitle}
              </span>
              <span className="text-[11px] bg-slate-800 text-slate-200 px-2 py-0.5 rounded font-mono">
                Measure: {activeMeasureDef.label}
              </span>
              {selectedMeasure === 'gross_profit' && (
                <span
                  className={`text-[11px] px-2 py-0.5 rounded font-medium flex items-center gap-1 ${
                    hasReliableCostData
                      ? 'bg-emerald-900/80 text-emerald-200'
                      : 'bg-amber-900/80 text-amber-200'
                  }`}
                >
                  {hasReliableCostData ? (
                    <>
                      <CheckCircle2 className="w-3 h-3" /> Historical Cost Verified
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-3 h-3" /> Partial Historical Cost
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-300 mt-0.5">{activeFiltersSummaryText}</p>
          </div>
          <div className="no-print flex items-center gap-2 text-xs">
            <span className="text-slate-300 font-mono">
              {pivotMatrix.rows.length} Rows × {pivotMatrix.columns.length} Columns
            </span>
            <span className="text-emerald-300 text-[11px]">
              Double-click any cell or total for Drill-Down
            </span>
          </div>
        </div>

        {/* Scrollable Matrix Container with Sticky Frozen Headers */}
        <div
          className={`${
            forPrint ? 'overflow-visible' : 'max-h-[62vh] overflow-auto'
          } relative`}
        >
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-20 bg-slate-100 text-slate-800 border-b-2 border-slate-300">
              <tr>
                {/* Row Dimension Headers */}
                {rowDims.map((dim, idx) => {
                  const dimLabel = DIMENSIONS.find((d) => d.key === dim)?.label || dim;
                  return (
                    <th
                      key={dim}
                      onClick={() => handleToggleSort('__ROW_KEY__')}
                      className={`text-left px-3 py-2 font-bold border-r border-slate-300 bg-slate-100 cursor-pointer hover:bg-slate-200 select-none whitespace-nowrap ${
                        idx === 0 ? 'sticky left-0 z-30 shadow-[1px_0_0_#cbd5e1]' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span>{dimLabel}</span>
                        {sortColumnKey === '__ROW_KEY__' ? (
                          sortDirection === 'asc' ? (
                            <ArrowUp className="w-3.5 h-3.5 text-emerald-700" />
                          ) : (
                            <ArrowDown className="w-3.5 h-3.5 text-emerald-700" />
                          )
                        ) : (
                          <ArrowUpDown className="w-3 h-3 text-slate-400" />
                        )}
                      </div>
                    </th>
                  );
                })}

                {/* Dynamic Column Headers */}
                {pivotMatrix.columns.map((col) => (
                  <th
                    key={col.key}
                    onClick={() => handleToggleSort(col.key)}
                    className="text-right px-2.5 py-2 font-bold border-r border-slate-200 bg-slate-100 cursor-pointer hover:bg-slate-200 select-none whitespace-nowrap min-w-[100px]"
                  >
                    <div className="flex items-center justify-end gap-1">
                      <span>{col.label}</span>
                      {sortColumnKey === col.key &&
                        (sortDirection === 'asc' ? (
                          <ArrowUp className="w-3 h-3 text-emerald-700" />
                        ) : (
                          <ArrowDown className="w-3 h-3 text-emerald-700" />
                        ))}
                    </div>
                  </th>
                ))}

                {/* Automatic Row Total Header */}
                <th
                  onClick={() => handleToggleSort('__ROW_TOTAL__')}
                  className="text-right px-3 py-2 font-bold bg-emerald-50 text-emerald-950 border-l-2 border-slate-300 cursor-pointer hover:bg-emerald-100 select-none whitespace-nowrap min-w-[115px]"
                >
                  <div className="flex items-center justify-end gap-1">
                    <span>Row Total</span>
                    {sortColumnKey === '__ROW_TOTAL__' ? (
                      sortDirection === 'asc' ? (
                        <ArrowUp className="w-3.5 h-3.5 text-emerald-700" />
                      ) : (
                        <ArrowDown className="w-3.5 h-3.5 text-emerald-700" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    )}
                  </div>
                </th>

                {showPercentShare && (
                  <th className="text-right px-2.5 py-2 font-bold bg-slate-100 text-slate-700 border-l border-slate-200 whitespace-nowrap w-20">
                    % Share
                  </th>
                )}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-200">
              {visibleDisplayRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={
                      rowDims.length + pivotMatrix.columns.length + (showPercentShare ? 2 : 1)
                    }
                    className="py-12 text-center text-slate-500"
                  >
                    No matching transaction records found for the selected filter criteria.
                  </td>
                </tr>
              ) : (
                visibleDisplayRows.map((dRow) => {
                  if (dRow.type === 'group') {
                    const isCollapsed = Boolean(collapsedGroups[dRow.groupKey]);
                    const gPct =
                      Math.abs(pivotMatrix.grandTotal) > 0.0001
                        ? ((dRow.rowTotal / pivotMatrix.grandTotal) * 100).toFixed(1)
                        : '0.0';
                    return (
                      <tr
                        key={`grp_${dRow.groupKey}`}
                        className="bg-slate-100/90 hover:bg-slate-200/70 font-bold text-slate-900"
                      >
                        <td
                          colSpan={rowDims.length}
                          onClick={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [dRow.groupKey]: !prev[dRow.groupKey],
                            }))
                          }
                          className="sticky left-0 z-10 bg-slate-100 px-3 py-1.5 border-r border-slate-300 cursor-pointer select-none"
                        >
                          <div className="flex items-center gap-1.5">
                            {isCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5 text-slate-700" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 text-slate-700" />
                            )}
                            <span>{dRow.groupLabel}</span>
                            <span className="text-[10px] font-normal bg-slate-200 text-slate-700 px-1.5 py-0.2 rounded">
                              {dRow.childCount}
                            </span>
                          </div>
                        </td>
                        {pivotMatrix.columns.map((col) => {
                          const val = Number(dRow.values[col.key] || 0);
                          return (
                            <td
                              key={col.key}
                              onDoubleClick={() =>
                                openDrilldown(
                                  `Group Drill-Down — ${dRow.groupLabel} × ${col.label}`,
                                  `Measure: ${activeMeasureDef.label}`,
                                  { ...dRow.drillFilters, ...col.drillFilters }
                                )
                              }
                              className="text-right px-2.5 py-1.5 font-mono border-r border-slate-200 cursor-pointer hover:bg-emerald-50"
                            >
                              {formatNumber(val, activeMeasureDef.isCurrency, showZeroAsBlank)}
                            </td>
                          );
                        })}
                        <td
                          onDoubleClick={() =>
                            openDrilldown(
                              `Group Total Drill-Down — ${dRow.groupLabel}`,
                              `Measure: ${activeMeasureDef.label}`,
                              dRow.drillFilters
                            )
                          }
                          className="text-right px-3 py-1.5 font-mono font-bold bg-emerald-100/60 text-emerald-950 border-l-2 border-slate-300 cursor-pointer"
                        >
                          {formatNumber(dRow.rowTotal, activeMeasureDef.isCurrency, false)}
                        </td>
                        {showPercentShare && (
                          <td className="text-right px-2.5 py-1.5 font-mono text-slate-700 border-l border-slate-200">
                            {gPct}%
                          </td>
                        )}
                      </tr>
                    );
                  }

                  const r = dRow.row;
                  const sharePct =
                    Math.abs(pivotMatrix.grandTotal) > 0.0001
                      ? ((r.rowTotal / pivotMatrix.grandTotal) * 100).toFixed(1)
                      : '0.0';

                  return (
                    <tr
                      key={r.rowKey}
                      className="hover:bg-emerald-50/40 transition-colors odd:bg-white even:bg-slate-50/50"
                    >
                      {r.rowParts.map((part, idx) => {
                        const displayPart =
                          rowDims[idx] === 'month' ? formatMonthLabel(part) : part;
                        return (
                          <td
                            key={`${r.rowKey}_p_${idx}`}
                            onDoubleClick={() =>
                              openDrilldown(
                                `Row Drill-Down — ${r.rowParts.join(' / ')}`,
                                `Measure: ${activeMeasureDef.label}`,
                                r.drillFilters
                              )
                            }
                            className={`px-3 py-1.5 font-medium text-slate-800 border-r border-slate-200 whitespace-nowrap cursor-pointer ${
                              idx === 0
                                ? 'sticky left-0 z-10 bg-white font-semibold shadow-[1px_0_0_#e2e8f0]'
                                : ''
                            }`}
                          >
                            {idx === 0 && dRow.parentGroupKey ? (
                              <span className="text-slate-400 pl-3">↳ {displayPart}</span>
                            ) : (
                              displayPart
                            )}
                          </td>
                        );
                      })}

                      {pivotMatrix.columns.map((col) => {
                        const val = Number(r.values[col.key] || 0);
                        const isNeg = val < -0.001;
                        return (
                          <td
                            key={col.key}
                            onDoubleClick={() =>
                              openDrilldown(
                                `Cell Drill-Down — ${r.rowParts.join(' / ')} × ${col.label}`,
                                `Measure: ${activeMeasureDef.label}`,
                                { ...r.drillFilters, ...col.drillFilters }
                              )
                            }
                            title="Double-click to view contributing invoices"
                            className={`text-right px-2.5 py-1.5 font-mono border-r border-slate-200 cursor-pointer hover:bg-emerald-100/70 ${
                              isNeg
                                ? 'text-rose-700 font-semibold'
                                : val > 0
                                ? 'text-slate-900'
                                : 'text-slate-400'
                            }`}
                          >
                            {formatNumber(val, activeMeasureDef.isCurrency, showZeroAsBlank)}
                          </td>
                        );
                      })}

                      {/* Automatic Row Total */}
                      <td
                        onDoubleClick={() =>
                          openDrilldown(
                            `Row Total Drill-Down — ${r.rowParts.join(' / ')}`,
                            `Measure: ${activeMeasureDef.label}`,
                            r.drillFilters
                          )
                        }
                        title="Double-click to view all transactions for this row"
                        className={`text-right px-3 py-1.5 font-mono font-bold bg-emerald-50/70 border-l-2 border-slate-300 cursor-pointer hover:bg-emerald-100 ${
                          r.rowTotal < -0.001 ? 'text-rose-700' : 'text-emerald-950'
                        }`}
                      >
                        {formatNumber(r.rowTotal, activeMeasureDef.isCurrency, false)}
                      </td>

                      {showPercentShare && (
                        <td className="text-right px-2.5 py-1.5 font-mono text-[11px] text-slate-600 border-l border-slate-200">
                          {sharePct}%
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>

            {/* Automatic Column Totals & Grand Total Footer */}
            <tfoot className="sticky bottom-0 z-20 bg-slate-900 text-white font-bold border-t-2 border-slate-700">
              <tr>
                <td
                  colSpan={rowDims.length}
                  className="sticky left-0 z-30 bg-slate-900 px-3 py-2.5 text-left uppercase tracking-wider text-xs border-r border-slate-700"
                >
                  GRAND TOTAL ({pivotMatrix.rows.length} {rowDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label).join(' / ')})
                </td>
                {pivotMatrix.columns.map((col) => {
                  const cTot = Number(pivotMatrix.colTotals[col.key] || 0);
                  return (
                    <td
                      key={col.key}
                      onDoubleClick={() =>
                        openDrilldown(
                          `Column Total Drill-Down — ${col.label}`,
                          `All transactions for column: ${col.label}`,
                          col.drillFilters
                        )
                      }
                      title="Double-click to inspect column transactions"
                      className="text-right px-2.5 py-2.5 font-mono border-r border-slate-700 cursor-pointer hover:bg-slate-800"
                    >
                      {formatNumber(cTot, activeMeasureDef.isCurrency, false)}
                    </td>
                  );
                })}
                <td
                  onDoubleClick={() =>
                    openDrilldown(
                      `Grand Total Drill-Down — ${activeReportTitle}`,
                      `All contributing transactions across selected filters`,
                      {}
                    )
                  }
                  title="Double-click to inspect all transactions in Grand Total"
                  className="text-right px-3 py-2.5 font-mono text-emerald-300 bg-slate-950 border-l-2 border-slate-700 cursor-pointer hover:bg-slate-800"
                >
                  {activeMeasureDef.isCurrency ? 'Rs. ' : ''}
                  {formatNumber(pivotMatrix.grandTotal, activeMeasureDef.isCurrency, false)}
                </td>
                {showPercentShare && (
                  <td className="text-right px-2.5 py-2.5 font-mono text-slate-300 border-l border-slate-700">
                    100.0%
                  </td>
                )}
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 pb-10">
      {/* ====================================================================
          TOP MODULE HEADER & 3-TAB NAVIGATION BAR
          ==================================================================== */}
      <div className="no-print bg-white border border-slate-200 rounded-lg px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-emerald-800 text-white flex items-center justify-center shadow-xs">
            <Table2 className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-bold text-slate-900">
                Crosstab & Visual Analytics
              </h1>
              <span className="text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded">
                Pivot Matrix & Interactive BI
              </span>
              {isOfflineData && (
                <span className="text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 px-2 py-0.5 rounded">
                  Local Offline DB
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Multi-dimensional Crosstab Pivot Tables, Visual Charts & Instant Invoice Drill-Down
            </p>
          </div>
        </div>

        {/* 3 Main Module Tabs */}
        <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-lg border border-slate-200">
          <button
            type="button"
            onClick={() => setActiveTab('crosstab')}
            className={`px-3.5 py-1.5 rounded-md text-xs font-bold flex items-center gap-1.5 transition-all ${
              activeTab === 'crosstab'
                ? 'bg-emerald-800 text-white shadow-xs'
                : 'text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Table2 className="w-3.5 h-3.5" />
            1. Crosstab Analysis
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('charts')}
            className={`px-3.5 py-1.5 rounded-md text-xs font-bold flex items-center gap-1.5 transition-all ${
              activeTab === 'charts'
                ? 'bg-emerald-800 text-white shadow-xs'
                : 'text-slate-700 hover:bg-slate-200'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5" />
            2. Charts & Visual Analytics
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('export')}
            className={`px-3.5 py-1.5 rounded-md text-xs font-bold flex items-center gap-1.5 transition-all ${
              activeTab === 'export'
                ? 'bg-emerald-800 text-white shadow-xs'
                : 'text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Printer className="w-3.5 h-3.5" />
            3. Export & Print
          </button>
        </div>

        {/* Quick Toolbar Actions */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowFiltersPanel((v) => !v)}
            className={`px-2.5 py-1.5 text-xs font-semibold rounded-md border flex items-center gap-1.5 ${
              showFiltersPanel
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
            }`}
          >
            <Filter className="w-3.5 h-3.5" />
            Filters
          </button>
          <button
            type="button"
            onClick={handleClearFilters}
            className="px-2.5 py-1.5 text-xs font-semibold rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 flex items-center gap-1"
            title="Clear all active filters"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Clear Filters
          </button>
          <button
            type="button"
            onClick={fetchAnalyticsData}
            disabled={loading}
            className="px-2.5 py-1.5 text-xs font-semibold rounded-md bg-emerald-700 hover:bg-emerald-800 text-white flex items-center gap-1 shadow-2xs disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* ====================================================================
          ADVANCED GLOBAL FILTERS BAR
          ==================================================================== */}
      {showFiltersPanel && (
        <div className="no-print bg-white border border-slate-200 rounded-lg p-3.5 shadow-xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="w-3.5 h-3.5 text-emerald-700" />
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                Advanced Multi-Criteria Filters
              </span>
              <span className="text-[11px] text-slate-500">
                (Auto-refreshes Crosstab & Charts simultaneously)
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {[
                { id: 'THIS_MONTH', label: 'This Month' },
                { id: 'LAST_3M', label: 'Last 3 Months' },
                { id: 'LAST_6M', label: 'Last 6 Months' },
                { id: 'THIS_YEAR', label: 'This Year' },
                { id: 'ALL_TIME', label: 'All Time' },
              ].map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyDatePreset(p.id as any)}
                  className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 hover:bg-emerald-50 hover:text-emerald-800 text-slate-700 rounded border border-slate-200"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2.5">
            {/* 1. From Date */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                From Date
              </label>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </div>

            {/* 2. To Date */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                To Date
              </label>
              <input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </div>

            {/* 3. Town */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Town
              </label>
              <select
                value={selectedTown}
                onChange={(e) => setSelectedTown(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Towns ({meta.towns.length})</option>
                {meta.towns.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            {/* 4. Customer */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Customer / Account
              </label>
              <select
                value={selectedCustomer}
                onChange={(e) => setSelectedCustomer(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Customers ({meta.customers.length})</option>
                {meta.customers.map((c) => (
                  <option key={c.id} value={c.account_name}>
                    {c.account_name} ({c.town_name})
                  </option>
                ))}
              </select>
            </div>

            {/* 5. Item Code */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Item Code
              </label>
              <input
                type="text"
                list="crosstab-item-codes-list"
                value={itemCodeFilter}
                onChange={(e) => setItemCodeFilter(e.target.value)}
                placeholder="Search code..."
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-600"
              />
              <datalist id="crosstab-item-codes-list">
                {meta.items.slice(0, 300).map((it) => (
                  <option key={it.id} value={it.item_code}>
                    {it.item_name}
                  </option>
                ))}
              </datalist>
            </div>

            {/* 6. Item Name */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Item Name
              </label>
              <input
                type="text"
                list="crosstab-item-names-list"
                value={itemNameFilter}
                onChange={(e) => setItemNameFilter(e.target.value)}
                placeholder="Search medicine..."
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-600"
              />
              <datalist id="crosstab-item-names-list">
                {meta.items.slice(0, 300).map((it) => (
                  <option key={it.id} value={it.item_name}>
                    {it.item_code}
                  </option>
                ))}
              </datalist>
            </div>

            {/* 7. Item Category */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Item Category
              </label>
              <select
                value={selectedCategory}
                onChange={(e) => setSelectedCategory(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Categories ({meta.categories.length})</option>
                {meta.categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            {/* 8. Company */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Company / Manufacturer
              </label>
              <select
                value={selectedCompany}
                onChange={(e) => setSelectedCompany(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Companies ({meta.companies.length})</option>
                {meta.companies.map((comp) => (
                  <option key={comp} value={comp}>
                    {comp}
                  </option>
                ))}
              </select>
            </div>

            {/* 9. Salesman */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Salesman
              </label>
              <select
                value={selectedSalesman}
                onChange={(e) => setSelectedSalesman(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Salesmen ({meta.salesmen.length})</option>
                {meta.salesmen.map((sm) => (
                  <option key={sm} value={sm}>
                    {sm}
                  </option>
                ))}
              </select>
            </div>

            {/* 10. Transaction Type */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Transaction Type
              </label>
              <select
                value={selectedTransactionType}
                onChange={(e) => setSelectedTransactionType(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Transactions</option>
                <option value="SALE">Sales Invoices Only</option>
                <option value="SALE_RETURN">Sales Returns Only</option>
                <option value="PURCHASE">Purchases Only</option>
                <option value="PURCHASE_RETURN">Purchase Returns Only</option>
              </select>
            </div>

            {/* 11. Invoice Type */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Invoice / Payment Type
              </label>
              <select
                value={selectedInvoiceType}
                onChange={(e) => setSelectedInvoiceType(e.target.value)}
                className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:ring-1 focus:ring-emerald-600"
              >
                <option value="ALL">All Invoice Types</option>
                {meta.invoiceTypes.map((it) => (
                  <option key={it} value={it}>
                    {it}
                  </option>
                ))}
              </select>
            </div>

            {/* 12. Matrix Search */}
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">
                Quick Row Search
              </label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-2" />
                <input
                  type="text"
                  value={matrixSearch}
                  onChange={(e) => setMatrixSearch(e.target.value)}
                  placeholder="Filter matrix rows..."
                  className="w-full pl-7 pr-2 py-1.5 text-xs border border-slate-300 rounded-md focus:ring-1 focus:ring-emerald-600"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          EXECUTIVE KPI SUMMARY STRIP
          ==================================================================== */}
      <div className="no-print grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div
          onClick={() =>
            openDrilldown('All Sales Invoices Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'SALE',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-emerald-500 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500">Net Sales Amount</div>
          <div className="text-sm font-mono font-bold text-emerald-800 mt-0.5">
            Rs. {formatNumber(summary.net_sales_amount, true, false)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Gross: Rs. {formatNumber(summary.gross_sales_amount, true, false)}
          </div>
        </div>

        <div
          onClick={() =>
            openDrilldown('Sales Quantity Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'SALE',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-sky-500 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500">Net Sales Quantity</div>
          <div className="text-sm font-mono font-bold text-sky-800 mt-0.5">
            {formatNumber(summary.net_sales_qty, false, false)} Units
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Sold: {formatNumber(summary.sales_qty, false, false)} | Ret: {formatNumber(summary.sales_return_qty, false, false)}
          </div>
        </div>

        <div
          onClick={() =>
            openDrilldown('Discounts Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'SALE',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-amber-500 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500">Total Discount Given</div>
          <div className="text-sm font-mono font-bold text-amber-700 mt-0.5">
            Rs. {formatNumber(summary.discount_amount, true, false)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Across {formatNumber(summary.tx_count, false, false)} transactions
          </div>
        </div>

        <div
          onClick={() =>
            openDrilldown('Purchases Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'PURCHASE',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-indigo-500 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500">Purchase Amount</div>
          <div className="text-sm font-mono font-bold text-indigo-800 mt-0.5">
            Rs. {formatNumber(summary.purchase_amount, true, false)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Qty: {formatNumber(summary.purchase_qty, false, false)} | Ret: Rs. {formatNumber(summary.purchase_return_amount, true, false)}
          </div>
        </div>

        <div
          onClick={() =>
            openDrilldown('Sales Returns Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'SALE_RETURN',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-rose-500 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500">Sales Returns</div>
          <div className="text-sm font-mono font-bold text-rose-700 mt-0.5">
            Rs. {formatNumber(summary.sales_return_amount, true, false)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Return Qty: {formatNumber(summary.sales_return_qty, false, false)} units
          </div>
        </div>

        <div
          onClick={() =>
            openDrilldown('Gross Profit Drill-Down', activeFiltersSummaryText, {
              drill_tx_type: 'SALE',
            })
          }
          className="bg-white border border-slate-200 rounded-lg p-2.5 shadow-2xs cursor-pointer hover:border-emerald-600 transition-colors"
        >
          <div className="text-[11px] font-semibold text-slate-500 flex items-center justify-between">
            <span>Gross Profit</span>
            {hasReliableCostData && (
              <span className="text-[9px] bg-emerald-50 text-emerald-700 px-1 rounded">
                FIFO Cost
              </span>
            )}
          </div>
          <div
            className={`text-sm font-mono font-bold mt-0.5 ${
              summary.gross_profit >= 0 ? 'text-emerald-700' : 'text-rose-700'
            }`}
          >
            Rs. {formatNumber(summary.gross_profit, true, false)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Margin:{' '}
            {summary.net_sales_amount > 0
              ? `${((summary.gross_profit / summary.net_sales_amount) * 100).toFixed(1)}%`
              : '0.0%'}
          </div>
        </div>
      </div>

      {error && (
        <div className="no-print bg-rose-50 border border-rose-200 text-rose-800 px-4 py-2.5 rounded-lg text-xs font-medium">
          {error}
        </div>
      )}

      {/* ====================================================================
          TAB 1: CROSSTAB ANALYSIS (DYNAMIC PIVOT MATRIX)
          ==================================================================== */}
      {activeTab === 'crosstab' && (
        <div className="no-print space-y-3">
          {/* 10 Required Predefined Reports Selector Bar */}
          <div className="bg-white border border-slate-200 rounded-lg p-3 shadow-xs">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-emerald-700" />
                Predefined Crosstab Matrix Reports (1–10)
              </span>
              <span className="text-[11px] text-slate-500">
                Select any predefined template or customize Rows & Columns below
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-1.5">
              {PREDEFINED_REPORTS.map((rep) => {
                const isSelected = activePredefinedId === rep.id;
                return (
                  <button
                    key={rep.id}
                    type="button"
                    onClick={() => handleSelectPredefinedReport(rep)}
                    className={`text-left px-2.5 py-2 rounded-md border transition-all ${
                      isSelected
                        ? 'bg-emerald-800 text-white border-emerald-900 shadow-xs'
                        : 'bg-slate-50 hover:bg-slate-100 text-slate-800 border-slate-200'
                    }`}
                  >
                    <div className="text-xs font-bold truncate">{rep.title}</div>
                    <div
                      className={`text-[10px] truncate mt-0.5 ${
                        isSelected ? 'text-emerald-100' : 'text-slate-500'
                      }`}
                    >
                      {rep.subtitle}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Pivot Builder: Dimensions (Rows / Columns) & Instant Measure Switcher */}
          <div className="bg-white border border-slate-200 rounded-lg p-3 shadow-xs space-y-3">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
              {/* Dimension Role Configurator (7 Dimensions) */}
              <div className="lg:col-span-7 space-y-1.5">
                <div className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                  Matrix Dimensions (Arrange as Rows or Columns)
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-1.5">
                  {DIMENSIONS.map((dim) => {
                    const isRow = rowDims.includes(dim.key);
                    const isCol = colDims.includes(dim.key);
                    return (
                      <div
                        key={dim.key}
                        className={`p-2 rounded-md border text-xs ${
                          isRow
                            ? 'bg-emerald-50/70 border-emerald-300'
                            : isCol
                            ? 'bg-sky-50/70 border-sky-300'
                            : 'bg-slate-50 border-slate-200'
                        }`}
                      >
                        <div className="font-bold text-slate-800 truncate mb-1.5">{dim.label}</div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => assignDimensionRole(dim.key, isRow ? 'none' : 'row')}
                            className={`flex-1 py-0.5 text-[10px] font-bold rounded ${
                              isRow
                                ? 'bg-emerald-700 text-white'
                                : 'bg-white text-slate-600 border border-slate-300 hover:bg-slate-100'
                            }`}
                          >
                            Row
                          </button>
                          <button
                            type="button"
                            onClick={() => assignDimensionRole(dim.key, isCol ? 'none' : 'col')}
                            className={`flex-1 py-0.5 text-[10px] font-bold rounded ${
                              isCol
                                ? 'bg-sky-700 text-white'
                                : 'bg-white text-slate-600 border border-slate-300 hover:bg-slate-100'
                            }`}
                          >
                            Col
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Measure Selector & Display Options */}
              <div className="lg:col-span-5 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                    Active Measure (Instant Switch)
                  </label>
                  <span className="text-[11px] text-slate-500">
                    {activeMeasureDef.isCurrency ? 'Currency (Rs.)' : 'Unit Quantity'}
                  </span>
                </div>
                <select
                  value={selectedMeasure}
                  onChange={(e) => setSelectedMeasure(e.target.value as MeasureKey)}
                  className="w-full px-3 py-2 text-xs font-bold border-2 border-emerald-700 rounded-md bg-emerald-50/40 text-slate-900 focus:ring-2 focus:ring-emerald-600"
                >
                  {MEASURES.map((m) => (
                    <option
                      key={m.key}
                      value={m.key}
                      disabled={m.key === 'gross_profit' && !hasReliableCostData}
                    >
                      {m.label} — {m.description}
                    </option>
                  ))}
                </select>

                {/* Matrix Display Preferences */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showZeroAsBlank}
                        onChange={(e) => setShowZeroAsBlank(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-600"
                      />
                      Show Zero as Blank
                    </label>
                    <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showPercentShare}
                        onChange={(e) => setShowPercentShare(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-600"
                      />
                      Show % Share
                    </label>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {rowDims.length > 1 && (
                      <>
                        <button
                          type="button"
                          onClick={() => setCollapsedGroups({})}
                          className="px-2 py-1 text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded flex items-center gap-1"
                        >
                          <Plus className="w-3 h-3" /> Expand All
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const all: Record<string, boolean> = {};
                            pivotMatrix.displayRows.forEach((r) => {
                              if (r.type === 'group') all[r.groupKey] = true;
                            });
                            setCollapsedGroups(all);
                          }}
                          className="px-2 py-1 text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded flex items-center gap-1"
                        >
                          <Minus className="w-3 h-3" /> Collapse All
                        </button>
                      </>
                    )}
                    <select
                      value={rowLimit}
                      onChange={(e) => setRowLimit(Number(e.target.value))}
                      className="px-2 py-1 text-[11px] font-semibold border border-slate-300 rounded bg-white text-slate-700"
                    >
                      <option value={100}>Show 100 Rows</option>
                      <option value={250}>Show 250 Rows</option>
                      <option value={500}>Show 500 Rows</option>
                      <option value={0}>Show All Rows ({pivotMatrix.rows.length})</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Quick Export Bar above Crosstab */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <div className="text-xs text-slate-600 flex items-center gap-2">
              <span className="font-semibold text-slate-800">Active Matrix:</span>
              <span>
                Rows: <strong>{rowDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label).join(' → ')}</strong>
              </span>
              <span>|</span>
              <span>
                Columns:{' '}
                <strong>
                  {colDims.length > 0
                    ? colDims.map((d) => DIMENSIONS.find((x) => x.key === d)?.label).join(' → ')
                    : 'Single Summary Column'}
                </strong>
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleExportCrosstabExcel}
                disabled={exportBusy !== null}
                className="px-2.5 py-1 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded flex items-center gap-1 shadow-2xs"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Export Excel (.xlsx)
              </button>
              <button
                type="button"
                onClick={handleExportCrosstabPdf}
                disabled={exportBusy !== null}
                className="px-2.5 py-1 text-xs font-semibold bg-slate-800 hover:bg-slate-900 text-white rounded flex items-center gap-1 shadow-2xs"
              >
                <FileText className="w-3.5 h-3.5" />
                Export PDF
              </button>
              <button
                type="button"
                onClick={() => handlePrintReport('crosstab')}
                className="px-2.5 py-1 text-xs font-semibold bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 rounded flex items-center gap-1"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Crosstab
              </button>
            </div>
          </div>

          {/* Main Crosstab Matrix Table */}
          {renderCrosstabMatrixTable(false)}
        </div>
      )}

      {/* ====================================================================
          TAB 2: CHARTS & VISUAL ANALYTICS
          ==================================================================== */}
      {activeTab === 'charts' && (
        <div className="no-print space-y-3">
          {renderVisualAnalyticsSection()}
        </div>
      )}

      {/* ====================================================================
          TAB 3: EXPORT & PRINT CENTER
          ==================================================================== */}
      {activeTab === 'export' && (
        <div className="no-print space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-5 shadow-xs space-y-5">
            <div className="border-b border-slate-200 pb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  Export & Print Center — Crosstab & Visual Analytics
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Generate formatted Excel spreadsheets (with genuine numeric cells), vector PDFs, high-res Chart PNGs, and A4 Portrait/Landscape printouts.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-xs font-semibold text-slate-700">Page Orientation:</label>
                <select
                  value={printOrientation}
                  onChange={(e) => setPrintOrientation(e.target.value as any)}
                  className="px-2.5 py-1.5 text-xs font-semibold border border-slate-300 rounded-md bg-white"
                >
                  <option value="auto">Auto (Landscape for wide matrices)</option>
                  <option value="portrait">A4 Portrait</option>
                  <option value="landscape">A4 Landscape</option>
                </select>
              </div>
            </div>

            {/* Active Report Summary Card */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div>
                <span className="text-slate-500 font-medium">Current Crosstab Report:</span>
                <div className="font-bold text-slate-900 mt-0.5">{activeReportTitle}</div>
              </div>
              <div>
                <span className="text-slate-500 font-medium">Selected Measure & Grand Total:</span>
                <div className="font-mono font-bold text-emerald-800 mt-0.5">
                  {activeMeasureDef.label}:{' '}
                  {activeMeasureDef.isCurrency ? 'Rs. ' : ''}
                  {formatNumber(pivotMatrix.grandTotal, activeMeasureDef.isCurrency, false)}
                </div>
              </div>
              <div>
                <span className="text-slate-500 font-medium">Active Filters:</span>
                <div className="text-slate-800 mt-0.5 truncate">{activeFiltersSummaryText}</div>
              </div>
            </div>

            {/* 7 Required Export & Print Action Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
              {/* 1. Export Crosstab to Excel */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-emerald-500 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-emerald-100 text-emerald-800 flex items-center justify-center mb-2.5">
                    <FileSpreadsheet className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">1. Export Crosstab to Excel</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Downloads a clean <code>.xlsx</code> workbook with report headers, dynamic columns, row totals, and Grand Total. All numbers are stored as native Excel numbers.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleExportCrosstabExcel}
                  disabled={exportBusy !== null}
                  className="mt-4 w-full py-2 px-3 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-md flex items-center justify-center gap-1.5 shadow-xs"
                >
                  <FileSpreadsheet className="w-4 h-4" />
                  Download Excel (.xlsx)
                </button>
              </div>

              {/* 2. Export Crosstab to PDF */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-slate-500 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-800 flex items-center justify-center mb-2.5">
                    <FileText className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">2. Export Crosstab to PDF</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Generates a multi-page A4 PDF with repeated table headers on every page, automatic landscape orientation for wide matrices, and page numbering.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleExportCrosstabPdf}
                  disabled={exportBusy !== null}
                  className="mt-4 w-full py-2 px-3 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-md flex items-center justify-center gap-1.5 shadow-xs"
                >
                  <FileText className="w-4 h-4" />
                  Download Crosstab PDF
                </button>
              </div>

              {/* 3. Export Charts to PNG */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-sky-500 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-sky-100 text-sky-800 flex items-center justify-center mb-2.5">
                    <ImageIcon className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">3. Export Charts to PNG</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Captures high-resolution 2x PNG snapshot of the Visual Analytics charts for presentations and sharing.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleExportCharts('png')}
                  disabled={exportBusy !== null}
                  className="mt-4 w-full py-2 px-3 bg-sky-700 hover:bg-sky-800 text-white text-xs font-bold rounded-md flex items-center justify-center gap-1.5 shadow-xs"
                >
                  <ImageIcon className="w-4 h-4" />
                  {exportBusy === 'charts_png' ? 'Rendering PNG...' : 'Download Charts PNG'}
                </button>
              </div>

              {/* 4. Export Charts to PDF */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-indigo-500 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-indigo-100 text-indigo-800 flex items-center justify-center mb-2.5">
                    <FileText className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">4. Export Charts to PDF</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Exports the Visual Analytics charts dashboard into a landscape A4 PDF document with title and filter metadata.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleExportCharts('pdf')}
                  disabled={exportBusy !== null}
                  className="mt-4 w-full py-2 px-3 bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-bold rounded-md flex items-center justify-center gap-1.5 shadow-xs"
                >
                  <FileText className="w-4 h-4" />
                  {exportBusy === 'charts_pdf' ? 'Rendering PDF...' : 'Download Charts PDF'}
                </button>
              </div>

              {/* 5. Print Crosstab */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-emerald-600 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-800 flex items-center justify-center mb-2.5">
                    <Printer className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">5. Print Crosstab Matrix</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Prints the active Crosstab Matrix with store header, selected filters, repeated column headers across pages, and Grand Totals.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handlePrintReport('crosstab')}
                  className="mt-4 w-full py-2 px-3 bg-white hover:bg-slate-50 text-slate-900 border border-slate-300 text-xs font-bold rounded-md flex items-center justify-center gap-1.5"
                >
                  <Printer className="w-4 h-4" />
                  Print Crosstab Report
                </button>
              </div>

              {/* 6 & 7. Print Charts & Print Combined Report */}
              <div className="border border-slate-200 rounded-lg p-4 hover:border-violet-500 transition-colors flex flex-col justify-between">
                <div>
                  <div className="w-9 h-9 rounded-lg bg-violet-100 text-violet-800 flex items-center justify-center mb-2.5">
                    <Printer className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">6 & 7. Print Charts / Combined</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Print either the Visual Analytics charts alone or a complete Combined Executive Report (Crosstab Matrix + Visual Charts).
                  </p>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handlePrintReport('charts')}
                    className="py-2 px-2 bg-white hover:bg-slate-50 text-slate-900 border border-slate-300 text-xs font-bold rounded-md flex items-center justify-center gap-1"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Print Charts
                  </button>
                  <button
                    type="button"
                    onClick={() => handlePrintReport('combined')}
                    className="py-2 px-2 bg-violet-700 hover:bg-violet-800 text-white text-xs font-bold rounded-md flex items-center justify-center gap-1 shadow-xs"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Combined Report
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          DEDICATED PRINTABLE AREA (VISIBLE DURING PRINT)
          ==================================================================== */}
      <div id="ams-crosstab-printable-root" ref={printAreaRef} className="hidden print:block space-y-6">
        <div className="border-b-2 border-slate-900 pb-3">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-lg font-bold text-slate-900 uppercase">
                ABRAR MEDICAL STORE — ADVANCED CROSSTAB & VISUAL ANALYTICS
              </h1>
              <p className="text-xs font-semibold text-slate-800 mt-0.5">
                Report: {activeReportTitle} | Measure: {activeMeasureDef.label}
              </p>
              <p className="text-[11px] text-slate-600 mt-0.5">{activeFiltersSummaryText}</p>
            </div>
            <div className="text-right text-[11px] text-slate-600 font-mono">
              <div>Printed: {new Date().toLocaleString()}</div>
              <div>
                Grand Total: {activeMeasureDef.isCurrency ? 'Rs. ' : ''}
                {formatNumber(pivotMatrix.grandTotal, activeMeasureDef.isCurrency, false)}
              </div>
            </div>
          </div>
        </div>

        {(printScope === 'crosstab' || printScope === 'combined') && renderCrosstabMatrixTable(true)}
        {(printScope === 'charts' || printScope === 'combined') && (
          <div className="pt-4">{renderVisualAnalyticsSection()}</div>
        )}
      </div>

      {/* ====================================================================
          DRILL-DOWN TRANSACTION MODAL (OPENS ON CELL DOUBLE-CLICK OR CHART CLICK)
          ==================================================================== */}
      {drilldown.open && (
        <div className="no-print fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-300 rounded-xl shadow-2xl w-full max-w-6xl max-h-[88vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="bg-slate-900 text-white px-5 py-3.5 flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <Eye className="w-4 h-4 text-emerald-400" />
                  <h3 className="text-sm font-bold">{drilldown.title}</h3>
                </div>
                <p className="text-xs text-slate-300 mt-0.5">{drilldown.subtitle}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportDrilldownExcel}
                  disabled={!drilldown.transactions.length}
                  className="px-2.5 py-1.5 text-xs font-semibold bg-emerald-700 hover:bg-emerald-600 text-white rounded-md flex items-center gap-1 disabled:opacity-40"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Export Excel
                </button>
                <button
                  type="button"
                  onClick={() => setDrilldown((prev) => ({ ...prev, open: false }))}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Drilldown Filter & Summary Subheader */}
            <div className="bg-slate-50 border-b border-slate-200 px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
              <div className="relative w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={drilldownSearch}
                  onChange={(e) => setDrilldownSearch(e.target.value)}
                  placeholder="Search invoice, customer, item..."
                  className="w-full pl-8 pr-3 py-1 text-xs border border-slate-300 rounded-md bg-white"
                />
              </div>

              {drilldown.totals && (
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <div>
                    <span className="text-slate-500">Lines:</span>{' '}
                    <span className="font-mono font-bold text-slate-900">
                      {drilldown.totals.count}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Total Qty:</span>{' '}
                    <span className="font-mono font-bold text-sky-800">
                      {formatNumber(drilldown.totals.quantity, false, false)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Total Discount:</span>{' '}
                    <span className="font-mono font-bold text-amber-700">
                      Rs. {formatNumber(drilldown.totals.discount_amount, true, false)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Total Net Amount:</span>{' '}
                    <span className="font-mono font-bold text-emerald-800">
                      Rs. {formatNumber(drilldown.totals.net_amount, true, false)}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Drilldown Transactions Table */}
            <div className="flex-1 overflow-auto">
              {drilldown.loading ? (
                <div className="py-16 text-center text-xs text-slate-500 flex flex-col items-center gap-2">
                  <RefreshCw className="w-5 h-5 animate-spin text-emerald-700" />
                  <span>Loading contributing transaction lines...</span>
                </div>
              ) : filteredDrilldownRows.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-500">
                  No contributing transactions found for this selection.
                </div>
              ) : (
                <table className="w-full border-collapse text-xs">
                  <thead className="sticky top-0 bg-slate-100 text-slate-800 border-b border-slate-300">
                    <tr>
                      <th className="text-left px-3 py-2 font-bold">Invoice Date</th>
                      <th className="text-left px-3 py-2 font-bold">Invoice Number</th>
                      <th className="text-left px-3 py-2 font-bold">Type</th>
                      <th className="text-left px-3 py-2 font-bold">Customer Name</th>
                      <th className="text-left px-3 py-2 font-bold">Town</th>
                      <th className="text-left px-3 py-2 font-bold">Item Code</th>
                      <th className="text-left px-3 py-2 font-bold">Item Name</th>
                      <th className="text-right px-3 py-2 font-bold">Quantity</th>
                      <th className="text-right px-3 py-2 font-bold">Rate</th>
                      <th className="text-right px-3 py-2 font-bold">Discount</th>
                      <th className="text-right px-3 py-2 font-bold">Net Amount</th>
                      <th className="text-center px-3 py-2 font-bold">Original Invoice</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filteredDrilldownRows.map((tx, idx) => (
                      <tr key={`${tx.invoice_number}_${tx.item_id}_${idx}`} className="hover:bg-slate-50">
                        <td className="px-3 py-1.5 font-mono text-slate-700 whitespace-nowrap">
                          {tx.invoice_date}
                        </td>
                        <td className="px-3 py-1.5 font-mono font-bold text-slate-900 whitespace-nowrap">
                          {tx.invoice_number}
                        </td>
                        <td className="px-3 py-1.5 whitespace-nowrap">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              tx.tx_type === 'SALE'
                                ? 'bg-emerald-100 text-emerald-800'
                                : tx.tx_type === 'SALE_RETURN'
                                ? 'bg-rose-100 text-rose-800'
                                : tx.tx_type === 'PURCHASE'
                                ? 'bg-indigo-100 text-indigo-800'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {tx.tx_type}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 font-medium text-slate-800">
                          {tx.customer_name}
                        </td>
                        <td className="px-3 py-1.5 text-slate-700">{tx.town_name}</td>
                        <td className="px-3 py-1.5 font-mono text-slate-700">{tx.item_code}</td>
                        <td className="px-3 py-1.5 font-medium text-slate-900">{tx.item_name}</td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold text-slate-900">
                          {formatNumber(tx.quantity, false, false)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-slate-700">
                          {formatNumber(tx.rate, true, false)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-amber-700">
                          {formatNumber(tx.discount_amount, true, false)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono font-bold text-emerald-800">
                          {formatNumber(tx.net_amount, true, false)}
                        </td>
                        <td className="px-3 py-1.5 text-center whitespace-nowrap">
                          {(tx.tx_type === 'SALE' || tx.tx_type === 'PURCHASE') &&
                            tx.invoice_id > 0 && (
                              <button
                                type="button"
                                onClick={() => handleOpenOriginalInvoice(tx)}
                                disabled={openingInvoiceId === tx.invoice_id}
                                className="px-2 py-1 text-[11px] font-semibold bg-slate-900 hover:bg-emerald-800 text-white rounded inline-flex items-center gap-1 transition-colors"
                              >
                                <ExternalLink className="w-3 h-3" />
                                {openingInvoiceId === tx.invoice_id ? 'Opening...' : 'Open Invoice'}
                              </button>
                            )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  {drilldown.totals && (
                    <tfoot className="sticky bottom-0 bg-slate-900 text-white font-bold">
                      <tr>
                        <td colSpan={7} className="px-3 py-2 text-left">
                          VERIFIED DRILL-DOWN TOTAL ({filteredDrilldownRows.length} Lines)
                        </td>
                        <td className="px-3 py-2 text-right font-mono">
                          {formatNumber(
                            filteredDrilldownRows.reduce((s, r) => s + Number(r.quantity || 0), 0),
                            false,
                            false
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono">—</td>
                        <td className="px-3 py-2 text-right font-mono text-amber-300">
                          Rs.{' '}
                          {formatNumber(
                            filteredDrilldownRows.reduce(
                              (s, r) => s + Number(r.discount_amount || 0),
                              0
                            ),
                            true,
                            false
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-emerald-300">
                          Rs.{' '}
                          {formatNumber(
                            filteredDrilldownRows.reduce((s, r) => s + Number(r.net_amount || 0), 0),
                            true,
                            false
                          )}
                        </td>
                        <td />
                      </tr>
                    </tfoot>
                  )}
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
