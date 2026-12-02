import React, { useEffect, useState, useCallback, useMemo, useRef, Suspense } from 'react';
import {
  getPakistanDateISO,
  getPakistanDateParts,
  addDaysToIsoDate,
  formatPKR,
  formatAppDate,
} from '../../utils/formatters';
import {
  ShoppingCart,
  ShoppingBag,
  TrendingUp,
  TrendingDown,
  ArrowDownLeft,
  ArrowUpRight,
  Wallet,
  Package,
  AlertTriangle,
  Clock,
  RefreshCw,
  Users,
  FileText,
  ArrowRight,
  Filter,
  Activity,
  ShieldAlert,
  Ban,
  Vault,
  Sparkles,
  Receipt,
  CreditCard,
  Layers,
} from 'lucide-react';
import { NavTabId } from '../layout/Sidebar';
import { api } from '../../services/api';

const DashboardCharts = React.lazy(() => import('./DashboardCharts'));

interface DashboardViewProps {
  onSelectTab: (tab: NavTabId) => void;
  onOpenSalesInvoice?: (invoiceId: number) => void;
  onOpenPurchaseInvoice?: (purchaseId: number) => void;
}

type DatePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'this_month'
  | 'last_month'
  | 'this_year'
  | 'custom';

type InventoryTab = 'low_stock' | 'near_expiry' | 'expired' | 'slow_moving';

function computePresetRange(preset: DatePreset): { startDate: string; endDate: string } {
  const today = getPakistanDateISO();
  const pk = getPakistanDateParts();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const firstOfMonth = `${pk.year}-${pad2(pk.month)}-01`;

  switch (preset) {
    case 'today':
      return { startDate: today, endDate: today };
    case 'yesterday': {
      const yIso = addDaysToIsoDate(today, -1);
      return { startDate: yIso, endDate: yIso };
    }
    case 'this_week': {
      const weekdayMap: Record<string, number> = {
        Monday: 0,
        Tuesday: 1,
        Wednesday: 2,
        Thursday: 3,
        Friday: 4,
        Saturday: 5,
        Sunday: 6,
      };
      const diff = weekdayMap[pk.weekday] ?? 0;
      return { startDate: addDaysToIsoDate(today, -diff), endDate: today };
    }
    case 'this_month':
      return { startDate: firstOfMonth, endDate: today };
    case 'last_month': {
      const prevYear = pk.month === 1 ? pk.year - 1 : pk.year;
      const prevMonth = pk.month === 1 ? 12 : pk.month - 1;
      const lastDayPrevMonth = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
      return {
        startDate: `${prevYear}-${pad2(prevMonth)}-01`,
        endDate: `${prevYear}-${pad2(prevMonth)}-${pad2(lastDayPrevMonth)}`,
      };
    }
    case 'this_year':
      return { startDate: `${pk.year}-01-01`, endDate: today };
    default:
      return { startDate: firstOfMonth, endDate: today };
  }
}

function useAnimatedNumber(target: number, reducedMotion: boolean, durationMs = 520): number {
  const [displayVal, setDisplayVal] = useState<number>(target);
  const prevTargetRef = useRef<number>(target);

  useEffect(() => {
    const end = Number(target || 0);
    if (reducedMotion || !Number.isFinite(end)) {
      prevTargetRef.current = end;
      setDisplayVal(end);
      return;
    }

    const start = Number.isFinite(prevTargetRef.current) ? prevTargetRef.current : 0;
    if (Math.abs(end - start) < 0.01) {
      setDisplayVal(end);
      return;
    }

    let rafId = 0;
    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplayVal(start + (end - start) * eased);
      if (t < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        prevTargetRef.current = end;
        setDisplayVal(end);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [target, reducedMotion, durationMs]);

  return displayVal;
}

const AnimatedMetric: React.FC<{
  value: number;
  isCurrency?: boolean;
  reducedMotion: boolean;
}> = ({ value, isCurrency = true, reducedMotion }) => {
  const animated = useAnimatedNumber(value, reducedMotion);
  return (
    <span className="font-mono tabular-nums">
      {isCurrency ? formatPKR(animated) : Math.round(animated).toLocaleString()}
    </span>
  );
};

interface Tilt3DCardProps {
  children: React.ReactNode;
  onClick?: () => void;
  reducedMotion: boolean;
  className?: string;
}

const Tilt3DCard: React.FC<Tilt3DCardProps> = ({
  children,
  onClick,
  reducedMotion,
  className = '',
}) => {
  const [tilt, setTilt] = useState<{ rx: number; ry: number; mx: number; my: number; active: boolean }>({
    rx: 0,
    ry: 0,
    mx: 50,
    my: 50,
    active: false,
  });

  const handleMouseMove = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (reducedMotion) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    setTilt({
      rx: (0.5 - py) * 7,
      ry: (px - 0.5) * 8,
      mx: px * 100,
      my: py * 100,
      active: true,
    });
  };

  const handleMouseLeave = () => {
    if (tilt.active) {
      setTilt({ rx: 0, ry: 0, mx: 50, my: 50, active: false });
    }
  };

  const transformStyle =
    !reducedMotion && tilt.active
      ? `perspective(1100px) rotateX(${tilt.rx.toFixed(2)}deg) rotateY(${tilt.ry.toFixed(2)}deg) translateY(-3px)`
      : 'perspective(1100px) rotateX(0deg) rotateY(0deg) translateY(0px)';

  return (
    <button
      type="button"
      onClick={onClick}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      style={{
        transform: transformStyle,
        transition: reducedMotion ? 'none' : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease, border-color 220ms ease',
      }}
      className={`relative overflow-hidden text-left cursor-pointer will-change-transform ${className}`}
    >
      {!reducedMotion && tilt.active && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background: `radial-gradient(240px circle at ${tilt.mx}% ${tilt.my}%, rgba(34,211,238,0.16), transparent 65%)`,
          }}
        />
      )}
      {children}
    </button>
  );
};

function computeDelta(current: number, previous: number, hasReliablePrevious: boolean) {
  if (!hasReliablePrevious) return null;
  if (Math.abs(previous) < 0.01) return null;
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  return {
    pct: Number(pct.toFixed(1)),
    positive: pct >= 0,
  };
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  onSelectTab,
  onOpenSalesInvoice,
  onOpenPurchaseInvoice,
}) => {
  const [preset, setPreset] = useState<DatePreset>('this_month');
  const initialRange = useMemo(() => computePresetRange('this_month'), []);
  const [startDate, setStartDate] = useState<string>(initialRange.startDate);
  const [endDate, setEndDate] = useState<string>(initialRange.endDate);

  const [inventoryTab, setInventoryTab] = useState<InventoryTab>('low_stock');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('ams_dashboard_reduced_motion');
      if (saved === 'true') return true;
      if (saved === 'false') return false;
      return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    } catch {
      return false;
    }
  });

  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const toggleReducedMotion = () => {
    setReducedMotion((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('ams_dashboard_reduced_motion', String(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const fetchAnalytics = useCallback(async (start: string, end: string) => {
    try {
      setLoading(true);
      setError(null);
      const res = await api.getDashboardAnalytics({ startDate: start, endDate: end });
      setData(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAnalytics(startDate, endDate);
  }, [fetchAnalytics, startDate, endDate]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleSynced = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void fetchAnalytics(startDate, endDate);
      }, 250);
    };
    window.addEventListener('ams-rehydration-completed', handleSynced);
    window.addEventListener('ams-data-synchronized', handleSynced);
    return () => {
      window.removeEventListener('ams-rehydration-completed', handleSynced);
      window.removeEventListener('ams-data-synchronized', handleSynced);
      if (timer) clearTimeout(timer);
    };
  }, [fetchAnalytics, startDate, endDate]);

  const handleSelectPreset = (nextPreset: DatePreset) => {
    setPreset(nextPreset);
    if (nextPreset !== 'custom') {
      const range = computePresetRange(nextPreset);
      setStartDate(range.startDate);
      setEndDate(range.endDate);
    }
  };

  const cards = data?.summaryCards || {
    todaySales: 0,
    todaySalesCount: 0,
    yesterdaySales: 0,
    yesterdaySalesCount: 0,
    periodSales: 0,
    periodSalesCount: 0,
    todayPurchases: 0,
    todayPurchasesCount: 0,
    yesterdayPurchases: 0,
    yesterdayPurchasesCount: 0,
    periodPurchases: 0,
    periodPurchasesCount: 0,
    todayGrossProfit: 0,
    yesterdayGrossProfit: 0,
    yesterdayProfitReliable: false,
    periodGrossProfit: 0,
    hasReliableCostData: false,
    totalReceivables: 0,
    receivablesCustomerCount: 0,
    totalPayables: 0,
    payablesSupplierCount: 0,
    cashInHand: 0,
    bankBalance: 0,
    totalStockValuationCost: 0,
    totalStockValuationRetail: 0,
    activeBatchesCount: 0,
    totalItems: 0,
    lowStockItemsCount: 0,
    outOfStockItemsCount: 0,
    nearExpiryItemsCount: 0,
    expiredItemsCount: 0,
  };

  const tables = data?.tables || {
    topSellingItems: [],
    slowMovingItems: [],
    recentSales: [],
    recentPurchases: [],
    recentReceipts: [],
    recentPayments: [],
    lowStockItems: [],
    outOfStockItems: [],
    nearExpiryItems: [],
    expiredItems: [],
    topCustomers: [],
    outstandingCustomers: [],
  };

  const salesDelta = computeDelta(
    Number(cards.todaySales || 0),
    Number(cards.yesterdaySales || 0),
    Number(cards.yesterdaySalesCount || 0) > 0
  );
  const purchasesDelta = computeDelta(
    Number(cards.todayPurchases || 0),
    Number(cards.yesterdayPurchases || 0),
    Number(cards.yesterdayPurchasesCount || 0) > 0
  );
  const profitDelta = computeDelta(
    Number(cards.todayGrossProfit || 0),
    Number(cards.yesterdayGrossProfit || 0),
    Boolean(cards.yesterdayProfitReliable && cards.hasReliableCostData)
  );

  // 8 Required Summary Cards
  const summaryCardsList = [
    {
      id: 'today-sales',
      title: "Today's Sales",
      numValue: Number(cards.todaySales || 0),
      isCurrency: true,
      subLabel: `Period: ${formatPKR(Number(cards.periodSales || 0))} · ${Number(cards.todaySalesCount || 0)} inv today`,
      delta: salesDelta,
      deltaLabel: 'vs yesterday',
      icon: ShoppingCart,
      iconTone: 'from-cyan-500/25 to-blue-600/25 border-cyan-400/35 text-cyan-300',
      glowTone: 'hover:border-cyan-400/45 hover:shadow-[0_22px_45px_-18px_rgba(34,211,238,0.42)]',
      targetTab: 'sales-register' as NavTabId,
    },
    {
      id: 'today-purchase',
      title: "Today's Purchase",
      numValue: Number(cards.todayPurchases || 0),
      isCurrency: true,
      subLabel: `Period: ${formatPKR(Number(cards.periodPurchases || 0))} · ${Number(cards.todayPurchasesCount || 0)} bills today`,
      delta: purchasesDelta,
      deltaLabel: 'vs yesterday',
      icon: ShoppingBag,
      iconTone: 'from-blue-500/25 to-indigo-600/25 border-blue-400/35 text-blue-300',
      glowTone: 'hover:border-blue-400/45 hover:shadow-[0_22px_45px_-18px_rgba(59,130,246,0.42)]',
      targetTab: 'purchase-history' as NavTabId,
    },
    {
      id: 'today-profit',
      title: "Today's Profit",
      numValue: Number(cards.todayGrossProfit || 0),
      isCurrency: true,
      subLabel: `Period Profit: ${formatPKR(Number(cards.periodGrossProfit || 0))}`,
      delta: profitDelta,
      deltaLabel: 'vs yesterday',
      icon: TrendingUp,
      iconTone:
        Number(cards.todayGrossProfit || 0) >= 0
          ? 'from-teal-500/25 to-cyan-600/25 border-teal-400/35 text-teal-300'
          : 'from-rose-500/25 to-orange-600/25 border-rose-400/35 text-rose-300',
      glowTone: 'hover:border-teal-400/45 hover:shadow-[0_22px_45px_-18px_rgba(20,184,166,0.4)]',
      targetTab: 'sales-profit-report' as NavTabId,
    },
    {
      id: 'cash-in-hand',
      title: 'Cash in Hand',
      numValue: Number(cards.cashInHand || 0),
      isCurrency: true,
      subLabel: `Bank Balance: ${formatPKR(Number(cards.bankBalance || 0))}`,
      delta: null,
      deltaLabel: '',
      icon: Wallet,
      iconTone: 'from-sky-500/25 to-cyan-600/25 border-sky-400/35 text-sky-300',
      glowTone: 'hover:border-sky-400/45 hover:shadow-[0_22px_45px_-18px_rgba(56,189,248,0.4)]',
      targetTab: 'cash-book-unified' as NavTabId,
    },
    {
      id: 'customer-receivables',
      title: 'Grand Total Receivable',
      numValue: Number(
        cards.grandTotalReceivable ??
          Number(cards.totalReceivables || 0) + Number(cards.localUdharReceivable || 0)
      ),
      isCurrency: true,
      subLabel: `Customer: ${formatPKR(Number(cards.monthlyCustomerReceivable ?? cards.totalReceivables ?? 0))} | Local Udhar: ${formatPKR(Number(cards.localUdharReceivable || 0))}`,
      delta: null,
      deltaLabel: '',
      icon: ArrowDownLeft,
      iconTone: 'from-amber-500/25 to-orange-600/25 border-amber-400/35 text-amber-300',
      glowTone: 'hover:border-amber-400/45 hover:shadow-[0_22px_45px_-18px_rgba(245,158,11,0.35)]',
      targetTab: 'local-udhar-register' as NavTabId,
    },
    {
      id: 'supplier-payables',
      title: 'Supplier Payables',
      numValue: Number(cards.totalPayables || 0),
      isCurrency: true,
      subLabel: `${Number(cards.payablesSupplierCount || 0)} Supplier Accounts (Cr)`,
      delta: null,
      deltaLabel: '',
      icon: ArrowUpRight,
      iconTone: 'from-rose-500/25 to-pink-600/25 border-rose-400/35 text-rose-300',
      glowTone: 'hover:border-rose-400/45 hover:shadow-[0_22px_45px_-18px_rgba(244,63,94,0.35)]',
      targetTab: 'aging-payables' as NavTabId,
    },
    {
      id: 'stock-valuation',
      title: 'Total Stock Valuation',
      numValue: Number(cards.totalStockValuationCost || 0),
      isCurrency: true,
      subLabel: `Retail Value: ${formatPKR(Number(cards.totalStockValuationRetail || 0))}`,
      delta: null,
      deltaLabel: '',
      icon: Vault,
      iconTone: 'from-indigo-500/25 to-blue-600/25 border-indigo-400/35 text-indigo-300',
      glowTone: 'hover:border-indigo-400/45 hover:shadow-[0_22px_45px_-18px_rgba(99,102,241,0.4)]',
      targetTab: 'stock-valuation' as NavTabId,
    },
    {
      id: 'total-items',
      title: 'Total Items',
      numValue: Number(cards.totalItems || 0),
      isCurrency: false,
      subLabel: `${Number(cards.activeBatchesCount || 0)} Active Stock Batches`,
      delta: null,
      deltaLabel: '',
      icon: Package,
      iconTone: 'from-cyan-500/25 to-teal-600/25 border-cyan-400/35 text-cyan-200',
      glowTone: 'hover:border-cyan-400/45 hover:shadow-[0_22px_45px_-18px_rgba(34,211,238,0.38)]',
      targetTab: 'items-master' as NavTabId,
    },
  ];

  // Inventory Summary Cards (all clickable to corresponding reports)
  const inventoryCards = [
    {
      id: 'inv-low-stock',
      title: 'Low Stock Items',
      value: Number(cards.lowStockItemsCount || 0),
      isCurrency: false,
      detail: 'Below reorder level',
      icon: AlertTriangle,
      tone: 'border-amber-400/30 text-amber-300 bg-amber-500/10',
      targetTab: 'low-stock' as NavTabId,
    },
    {
      id: 'inv-out-stock',
      title: 'Out of Stock Items',
      value: Number(cards.outOfStockItemsCount || 0),
      isCurrency: false,
      detail: 'Zero available units',
      icon: ShieldAlert,
      tone: 'border-rose-400/30 text-rose-300 bg-rose-500/10',
      targetTab: 'low-stock' as NavTabId,
    },
    {
      id: 'inv-near-expiry',
      title: 'Near Expiry Medicines',
      value: Number(cards.nearExpiryItemsCount || 0),
      isCurrency: false,
      detail: 'Expiring within 90 days',
      icon: Clock,
      tone: 'border-orange-400/30 text-orange-300 bg-orange-500/10',
      targetTab: 'near-expiry' as NavTabId,
    },
    {
      id: 'inv-expired',
      title: 'Expired Medicines',
      value: Number(cards.expiredItemsCount || 0),
      isCurrency: false,
      detail: 'Past expiry date in stock',
      icon: Ban,
      tone: 'border-red-400/35 text-red-300 bg-red-500/12',
      targetTab: 'expired-items' as NavTabId,
    },
    {
      id: 'inv-valuation',
      title: 'Total Inventory Value',
      value: Number(cards.totalStockValuationCost || 0),
      isCurrency: true,
      detail: `Retail: ${formatPKR(Number(cards.totalStockValuationRetail || 0))}`,
      icon: Vault,
      tone: 'border-cyan-400/35 text-cyan-300 bg-cyan-500/12',
      targetTab: 'stock-valuation' as NavTabId,
    },
  ];

  const glassSurface =
    'relative rounded-2xl bg-[#0b1530]/85 backdrop-blur-md border border-cyan-400/18 shadow-[0_20px_45px_-22px_rgba(6,182,212,0.32),inset_0_1px_0_0_rgba(165,243,252,0.14)] overflow-hidden';

  const transitionCls = reducedMotion ? '' : 'transition-all duration-200';

  return (
    <div className="relative -mx-2 sm:-mx-3 md:-mx-4 -mt-2 px-3 sm:px-5 pt-4 pb-12 min-h-full bg-[#060b19] text-slate-100 rounded-2xl overflow-hidden">
      {/* Subtle 3D Pharmaceutical Spatial Ambient Lighting */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        <div
          className="absolute -top-28 -left-24 w-[480px] h-[480px] rounded-full opacity-25 blur-3xl"
          style={{ background: 'radial-gradient(circle, rgba(37,99,235,0.55), transparent 70%)' }}
        />
        <div
          className="absolute top-40 -right-24 w-[420px] h-[420px] rounded-full opacity-20 blur-3xl"
          style={{ background: 'radial-gradient(circle, rgba(6,182,212,0.55), transparent 70%)' }}
        />
        <div
          className="absolute inset-0 opacity-[0.06]"
          style={{
            backgroundImage:
              'linear-gradient(to right, rgba(34,211,238,0.4) 1px, transparent 1px), linear-gradient(to bottom, rgba(34,211,238,0.4) 1px, transparent 1px)',
            backgroundSize: '44px 44px',
          }}
        />
      </div>

      <div className="relative z-10 space-y-5">
        {/* TOP COMMAND HEADER */}
        <div className={`${glassSurface} p-4 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3`}>
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-blue-600/35 to-cyan-500/25 border border-cyan-400/40 text-cyan-300 flex items-center justify-center shrink-0 shadow-[0_0_24px_rgba(34,211,238,0.28)]">
              <Activity className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-extrabold tracking-tight text-white">
                ABRAR MEDICAL STORE DAULATOUR
              </h2>
              <p className="text-xs text-slate-400 mt-0.5 font-mono">
                {startDate} to {endDate}
                {data?.offline ? ' · Offline IndexedDB Mode' : ' · Local SQLite Ledger'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Date Range Presets */}
            <div className="flex flex-wrap items-center bg-[#071024] p-1 rounded-xl border border-cyan-400/18 gap-0.5">
              {(
                [
                  { id: 'today', label: 'Today' },
                  { id: 'yesterday', label: 'Yesterday' },
                  { id: 'this_week', label: 'This Week' },
                  { id: 'this_month', label: 'This Month' },
                  { id: 'last_month', label: 'Last Month' },
                  { id: 'this_year', label: 'This Year' },
                  { id: 'custom', label: 'Custom' },
                ] as Array<{ id: DatePreset; label: string }>
              ).map((btn) => (
                <button
                  key={btn.id}
                  type="button"
                  onClick={() => handleSelectPreset(btn.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer ${transitionCls} ${
                    preset === btn.id
                      ? 'bg-gradient-to-r from-blue-600 to-cyan-500 text-white shadow-[0_0_16px_rgba(34,211,238,0.3)]'
                      : 'text-slate-400 hover:text-cyan-200 hover:bg-white/5'
                  }`}
                >
                  {btn.label}
                </button>
              ))}
            </div>

            {/* Custom Dates */}
            <div className="flex items-center gap-1.5 bg-[#071024] px-2.5 py-1.5 rounded-xl border border-cyan-400/18">
              <Filter className="w-3.5 h-3.5 text-cyan-400/80" />
              <input
                type="date"
                value={startDate}
                onChange={(e) => {
                  setPreset('custom');
                  setStartDate(e.target.value);
                }}
                aria-label="Start date"
                className="text-xs font-mono text-slate-200 bg-transparent focus:outline-none [color-scheme:dark]"
              />
              <span className="text-slate-500 text-xs">to</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => {
                  setPreset('custom');
                  setEndDate(e.target.value);
                }}
                aria-label="End date"
                className="text-xs font-mono text-slate-200 bg-transparent focus:outline-none [color-scheme:dark]"
              />
            </div>

            {/* Reduced Motion Toggle */}
            <button
              type="button"
              onClick={toggleReducedMotion}
              aria-pressed={reducedMotion}
              title="Toggle subtle 3D perspective & motion effects"
              className={`px-2.5 py-1.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${transitionCls} ${
                reducedMotion
                  ? 'bg-cyan-500/15 border-cyan-400/40 text-cyan-200'
                  : 'bg-[#071024] border-cyan-400/18 text-slate-300 hover:border-cyan-400/40 hover:text-cyan-200'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{reducedMotion ? 'Reduced Motion: On' : '3D Motion'}</span>
            </button>

            {/* Refresh */}
            <button
              type="button"
              onClick={() => fetchAnalytics(startDate, endDate)}
              disabled={loading}
              className={`px-3 py-1.5 rounded-xl bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 text-white text-xs font-bold flex items-center gap-1.5 shadow-[0_0_20px_rgba(34,211,238,0.28)] cursor-pointer disabled:opacity-60 ${transitionCls}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading && !reducedMotion ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* QUICK OPERATIONAL SHORTCUTS */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          {[
            {
              label: 'New Sales Invoice',
              tab: 'sales-pos' as NavTabId,
              icon: ShoppingCart,
              primary: true,
            },
            {
              label: 'New Purchase Bill',
              tab: 'purchases-bill' as NavTabId,
              icon: ShoppingBag,
              primary: false,
            },
            {
              label: 'Cash Book Entry',
              tab: 'cash-book-unified' as NavTabId,
              icon: Wallet,
              primary: false,
            },
            {
              label: 'Item Master',
              tab: 'items-master' as NavTabId,
              icon: Package,
              primary: false,
            },
            {
              label: 'Party Ledgers',
              tab: 'party-ledger' as NavTabId,
              icon: Users,
              primary: false,
            },
            {
              label: 'Crosstab & Analytics',
              tab: 'crosstab-analytics' as NavTabId,
              icon: Layers,
              primary: false,
            },
          ].map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.tab}
                type="button"
                onClick={() => onSelectTab(action.tab)}
                className={`flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-bold cursor-pointer ${transitionCls} ${
                  action.primary
                    ? 'bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 text-white shadow-[0_10px_25px_-10px_rgba(34,211,238,0.6)]'
                    : 'bg-[#0b1530]/85 hover:bg-[#101f44] text-slate-200 border border-cyan-400/18 hover:border-cyan-400/40'
                }`}
              >
                <span className="flex items-center gap-2 truncate">
                  <Icon className={`w-4 h-4 shrink-0 ${action.primary ? 'text-white' : 'text-cyan-300'}`} />
                  <span className="truncate">{action.label}</span>
                </span>
                <ArrowRight className="w-3.5 h-3.5 opacity-75 shrink-0" />
              </button>
            );
          })}
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-400/40 text-rose-200 text-xs font-medium flex items-center justify-between">
            <span>Unable to refresh analytics: {error}</span>
            <button
              type="button"
              onClick={() => fetchAnalytics(startDate, endDate)}
              className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {/* 8 FLOATING 3D SUMMARY CARDS */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {summaryCardsList.map((card) => {
            const Icon = card.icon;
            return (
              <Tilt3DCard
                key={card.id}
                onClick={() => onSelectTab(card.targetTab)}
                reducedMotion={reducedMotion}
                className={`rounded-2xl bg-gradient-to-br from-[#0e1b3b]/95 via-[#0a132c]/95 to-[#070e21]/95 backdrop-blur-md border border-cyan-400/20 p-4 shadow-[0_18px_40px_-20px_rgba(6,182,212,0.38),inset_0_1px_0_0_rgba(165,243,252,0.18)] flex flex-col justify-between group ${card.glowTone}`}
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="min-w-0">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block">
                      {card.title}
                    </span>
                    <div className="text-xl font-extrabold text-white mt-1.5 tracking-tight">
                      <AnimatedMetric
                        value={card.numValue}
                        isCurrency={card.isCurrency}
                        reducedMotion={reducedMotion}
                      />
                    </div>
                  </div>
                  <div
                    className={`w-10 h-10 rounded-xl bg-gradient-to-br border flex items-center justify-center shrink-0 shadow-[0_8px_20px_-8px_rgba(34,211,238,0.45)] ${card.iconTone}`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                </div>

                <div className="mt-3.5 pt-2.5 border-t border-cyan-400/12 flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-slate-400 truncate">{card.subLabel}</span>
                  {card.delta ? (
                    <span
                      className={`inline-flex items-center gap-0.5 font-mono font-bold shrink-0 tabular-nums ${
                        card.delta.positive ? 'text-cyan-300' : 'text-rose-300'
                      }`}
                    >
                      {card.delta.positive ? (
                        <TrendingUp className="w-3 h-3" />
                      ) : (
                        <TrendingDown className="w-3 h-3" />
                      )}
                      {card.delta.positive ? '+' : ''}
                      {card.delta.pct}% {card.deltaLabel}
                    </span>
                  ) : (
                    <span className="text-cyan-300/80 group-hover:text-cyan-200 font-semibold shrink-0">
                      Open →
                    </span>
                  )}
                </div>
              </Tilt3DCard>
            );
          })}
        </div>

        {/* INTERACTIVE ANALYTICS SECTION (LAZY LOADED) */}
        <Suspense
          fallback={
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              <div className={`${glassSurface} h-72 p-4 flex items-center justify-center text-xs text-cyan-300/70`}>
                Loading interactive analytics charts...
              </div>
              <div className={`${glassSurface} h-72 p-4 flex items-center justify-center text-xs text-cyan-300/70`}>
                Preparing database series...
              </div>
            </div>
          }
        >
          <DashboardCharts
            data={data}
            startDate={startDate}
            endDate={endDate}
            reducedMotion={reducedMotion}
            onSelectTab={onSelectTab}
          />
        </Suspense>

        {/* INVENTORY INTELLIGENCE SECTION */}
        <div className={glassSurface}>
          <div className="px-4 py-3.5 border-b border-cyan-400/12 flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-[#0e1c3f]/75 to-transparent">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-400/30 text-cyan-300 flex items-center justify-center">
                <Package className="w-4 h-4" />
              </span>
              <div>
                <h3 className="text-sm font-bold text-slate-100 tracking-tight">
                  Inventory Status & Stock Risk Matrix
                </h3>
                <p className="text-[11px] text-slate-400">
                  Click any inventory metric or alert row to open the full pharmacy report
                </p>
              </div>
            </div>

            <div className="flex items-center bg-[#071024] p-0.5 rounded-lg border border-cyan-400/20">
              {(
                [
                  { id: 'low_stock', label: `Low / Out (${tables.lowStockItems.length})` },
                  { id: 'near_expiry', label: `Near Expiry (${tables.nearExpiryItems.length})` },
                  { id: 'expired', label: `Expired (${tables.expiredItems?.length || 0})` },
                  { id: 'slow_moving', label: `Slow Moving (${tables.slowMovingItems.length})` },
                ] as Array<{ id: InventoryTab; label: string }>
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setInventoryTab(t.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${transitionCls} ${
                    inventoryTab === t.id
                      ? 'bg-gradient-to-r from-blue-600 to-cyan-500 text-white'
                      : 'text-slate-400 hover:text-cyan-200'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-4 space-y-4">
            {/* 5 Clickable Inventory Summary Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              {inventoryCards.map((ic) => {
                const Icon = ic.icon;
                return (
                  <Tilt3DCard
                    key={ic.id}
                    onClick={() => onSelectTab(ic.targetTab)}
                    reducedMotion={reducedMotion}
                    className="rounded-xl bg-[#071024]/90 border border-cyan-400/18 hover:border-cyan-400/45 p-3.5 flex flex-col justify-between group"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                          {ic.title}
                        </span>
                        <div className="text-lg font-extrabold text-white mt-1">
                          <AnimatedMetric
                            value={ic.value}
                            isCurrency={ic.isCurrency}
                            reducedMotion={reducedMotion}
                          />
                        </div>
                      </div>
                      <span
                        className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${ic.tone}`}
                      >
                        <Icon className="w-4 h-4" />
                      </span>
                    </div>
                    <div className="mt-2.5 pt-2 border-t border-cyan-400/10 flex items-center justify-between text-[11px] text-slate-400">
                      <span className="truncate">{ic.detail}</span>
                      <span className="text-cyan-300 group-hover:translate-x-0.5 transition-transform shrink-0">
                        →
                      </span>
                    </div>
                  </Tilt3DCard>
                );
              })}
            </div>

            {/* Active Inventory Drilldown Table */}
            <div className="rounded-xl bg-[#071024]/70 border border-cyan-400/15 overflow-x-auto">
              {inventoryTab === 'low_stock' && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 text-[10px] font-bold uppercase text-slate-400">
                      <th className="py-2.5 px-3">Medicine</th>
                      <th className="py-2.5 px-3 text-right">Current Stock</th>
                      <th className="py-2.5 px-3 text-right">Reorder Level</th>
                      <th className="py-2.5 px-3 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {tables.lowStockItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-slate-400">
                          All active medicines are above reorder thresholds.
                        </td>
                      </tr>
                    ) : (
                      tables.lowStockItems.map((item: any) => (
                        <tr
                          key={item.id}
                          onClick={() => onSelectTab('low-stock')}
                          className="hover:bg-cyan-500/10 cursor-pointer"
                        >
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-100">{item.item_name}</div>
                            <div className="text-[10px] text-slate-400 font-mono">
                              {item.item_code}
                              {item.company_name ? ` · ${item.company_name}` : ''}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-rose-300 tabular-nums">
                            {item.current_stock_units}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-300 tabular-nums">
                            {item.reorder_level}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-[11px] font-bold">
                            <span
                              className={
                                Number(item.current_stock_units || 0) <= 0
                                  ? 'text-rose-300'
                                  : 'text-amber-300'
                              }
                            >
                              {Number(item.current_stock_units || 0) <= 0
                                ? 'Out of Stock'
                                : 'Low Stock'}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {inventoryTab === 'near_expiry' && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 text-[10px] font-bold uppercase text-slate-400">
                      <th className="py-2.5 px-3">Medicine & Batch</th>
                      <th className="py-2.5 px-3">Expiry Date</th>
                      <th className="py-2.5 px-3 text-right">Stock Units</th>
                      <th className="py-2.5 px-3 text-right">Days Remaining</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {tables.nearExpiryItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-slate-400">
                          No stocked batches expiring within the next 90 days.
                        </td>
                      </tr>
                    ) : (
                      tables.nearExpiryItems.map((batch: any) => (
                        <tr
                          key={batch.batch_id}
                          onClick={() => onSelectTab('near-expiry')}
                          className="hover:bg-cyan-500/10 cursor-pointer"
                        >
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-100">{batch.item_name}</div>
                            <div className="text-[10px] text-slate-400 font-mono">
                              Batch: {batch.batch_number}
                            </div>
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-300">
                            {formatAppDate(batch.expiry_date)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-200 tabular-nums">
                            {batch.total_stock_units}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-amber-300 tabular-nums">
                            {batch.days_remaining}d
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {inventoryTab === 'expired' && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 text-[10px] font-bold uppercase text-slate-400">
                      <th className="py-2.5 px-3">Medicine & Batch</th>
                      <th className="py-2.5 px-3">Expiry Date</th>
                      <th className="py-2.5 px-3 text-right">Units</th>
                      <th className="py-2.5 px-3 text-right">Cost Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {!tables.expiredItems || tables.expiredItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-slate-400">
                          No expired medicine batches remaining in active stock.
                        </td>
                      </tr>
                    ) : (
                      tables.expiredItems.map((batch: any) => (
                        <tr
                          key={batch.batch_id}
                          onClick={() => onSelectTab('expired-items')}
                          className="hover:bg-rose-500/10 cursor-pointer"
                        >
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-100">{batch.item_name}</div>
                            <div className="text-[10px] text-slate-400 font-mono">
                              Batch: {batch.batch_number}
                            </div>
                          </td>
                          <td className="py-2 px-3 font-mono text-rose-300">
                            {formatAppDate(batch.expiry_date)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-200 tabular-nums">
                            {batch.total_stock_units}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-rose-300 tabular-nums">
                            {formatPKR(Number(batch.cost_value || 0))}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}

              {inventoryTab === 'slow_moving' && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 text-[10px] font-bold uppercase text-slate-400">
                      <th className="py-2.5 px-3">Item</th>
                      <th className="py-2.5 px-3 text-right">Current Stock</th>
                      <th className="py-2.5 px-3 text-right">Sold in Period</th>
                      <th className="py-2.5 px-3 text-right">Last Sold</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {tables.slowMovingItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-slate-400">
                          No stocked items found.
                        </td>
                      </tr>
                    ) : (
                      tables.slowMovingItems.map((item: any) => (
                        <tr
                          key={item.itemId}
                          onClick={() => onSelectTab('stock-datasheet')}
                          className="hover:bg-cyan-500/10 cursor-pointer"
                        >
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-100">{item.itemName}</div>
                            <div className="text-[10px] text-slate-400 font-mono">
                              {item.itemCode}
                              {item.companyName ? ` · ${item.companyName}` : ''}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-slate-200 tabular-nums">
                            {item.stockUnits} u
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-amber-300 tabular-nums">
                            {item.unitsSoldInPeriod} u
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-400">
                            {item.lastSoldDate || 'No sales'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>

        {/* RECENT ACTIVITY MATRIX (4 LIVE TRANSACTION STREAMS) */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* 1. Recent Sales */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-cyan-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Recent Sales
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onSelectTab('sales-register')}
                className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                Sales Register →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Invoice #</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Customer</th>
                    <th className="py-2 px-3 text-right">Net Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {tables.recentSales.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No completed sales recorded yet.
                      </td>
                    </tr>
                  ) : (
                    tables.recentSales.map((sale: any) => (
                      <tr
                        key={sale.id}
                        onClick={() =>
                          onOpenSalesInvoice
                            ? onOpenSalesInvoice(Number(sale.id))
                            : onSelectTab('sales-register')
                        }
                        className="hover:bg-cyan-500/10 cursor-pointer"
                        title="Open original sales invoice"
                      >
                        <td className="py-2 px-3 font-mono font-bold text-cyan-300">
                          {sale.invoiceNumber}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-400">{sale.invoiceDate}</td>
                        <td className="py-2 px-3 font-medium text-slate-200 truncate max-w-[180px]">
                          {sale.customerName}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-white tabular-nums">
                          {formatPKR(sale.netTotal)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* 2. Recent Purchases */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-4 h-4 text-blue-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Recent Purchases
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onSelectTab('purchase-history')}
                className="text-[11px] font-semibold text-blue-300 hover:text-blue-200 cursor-pointer"
              >
                Purchase History →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Bill #</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Supplier</th>
                    <th className="py-2 px-3 text-right">Net Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {tables.recentPurchases.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No purchase bills recorded yet.
                      </td>
                    </tr>
                  ) : (
                    tables.recentPurchases.map((bill: any) => (
                      <tr
                        key={bill.id}
                        onClick={() =>
                          onOpenPurchaseInvoice
                            ? onOpenPurchaseInvoice(Number(bill.id))
                            : onSelectTab('purchase-history')
                        }
                        className="hover:bg-blue-500/10 cursor-pointer"
                        title="Open original purchase bill"
                      >
                        <td className="py-2 px-3 font-mono font-bold text-blue-300">
                          {bill.billNumber}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-400">{bill.billDate}</td>
                        <td className="py-2 px-3 font-medium text-slate-200 truncate max-w-[180px]">
                          {bill.supplierName}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-white tabular-nums">
                          {formatPKR(bill.netTotal)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* 3. Recent Payments */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-rose-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Recent Payments
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onSelectTab('payment-voucher')}
                className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                Payment Vouchers →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Voucher #</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Paid To</th>
                    <th className="py-2 px-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {!tables.recentPayments || tables.recentPayments.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No payment vouchers recorded yet.
                      </td>
                    </tr>
                  ) : (
                    tables.recentPayments.map((pay: any, i: number) => (
                      <tr
                        key={`${pay.voucherNumber}-${i}`}
                        onClick={() =>
                          onSelectTab((pay.sourceRoute as NavTabId) || 'cash-book-unified')
                        }
                        className="hover:bg-rose-500/10 cursor-pointer"
                        title="Open voucher ledger"
                      >
                        <td className="py-2 px-3 font-mono font-bold text-rose-300">
                          {pay.voucherNumber}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-400">{pay.voucherDate}</td>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-200 truncate max-w-[180px]">
                            {pay.partyName}
                          </div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            {pay.modeLabel}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-rose-200 tabular-nums">
                          {formatPKR(Number(pay.amount || 0))}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* 4. Recent Receipts */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <Receipt className="w-4 h-4 text-teal-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Recent Receipts
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onSelectTab('receipt-voucher')}
                className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                Receipt Vouchers →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Voucher #</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Received From</th>
                    <th className="py-2 px-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {!tables.recentReceipts || tables.recentReceipts.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No receipt vouchers recorded yet.
                      </td>
                    </tr>
                  ) : (
                    tables.recentReceipts.map((rec: any, i: number) => (
                      <tr
                        key={`${rec.voucherNumber}-${i}`}
                        onClick={() =>
                          onSelectTab((rec.sourceRoute as NavTabId) || 'cash-book-unified')
                        }
                        className="hover:bg-teal-500/10 cursor-pointer"
                        title="Open receipt ledger"
                      >
                        <td className="py-2 px-3 font-mono font-bold text-teal-300">
                          {rec.voucherNumber}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-400">{rec.voucherDate}</td>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-200 truncate max-w-[180px]">
                            {rec.partyName}
                          </div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            {rec.modeLabel}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-teal-200 tabular-nums">
                          {formatPKR(Number(rec.amount || 0))}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* CUSTOMER INTELLIGENCE & RECEIVABLES ROW (PRESERVED UTILITY) */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* Top Customers */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-cyan-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Top Customers ({startDate} to {endDate})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onSelectTab('sales-customer-wise')}
                className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                Customer Sales →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Customer</th>
                    <th className="py-2 px-3 text-right">Invoices</th>
                    <th className="py-2 px-3 text-right">Total Sales</th>
                    <th className="py-2 px-3 text-right">Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {tables.topCustomers.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No customer sales in selected period.
                      </td>
                    </tr>
                  ) : (
                    tables.topCustomers.map((cust: any, i: number) => (
                      <tr key={`${cust.accountId}-${i}`} className="hover:bg-cyan-500/5">
                        <td className="py-2 px-3">
                          <div className="font-semibold text-slate-200">{cust.customerName}</div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            {cust.accountCode}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-slate-300 tabular-nums">
                          {cust.invoiceCount}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-white tabular-nums">
                          {formatPKR(cust.totalSales)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-teal-300 tabular-nums">
                          {formatPKR(cust.totalPaid)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Outstanding Customer Balances */}
          <div className={glassSurface}>
            <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
              <div className="flex items-center gap-2">
                <ArrowDownLeft className="w-4 h-4 text-amber-300" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                  Outstanding Customer Receivables
                </h3>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => onSelectTab('local-udhar-register')}
                  className="text-[11px] font-semibold text-emerald-300 hover:text-emerald-200 cursor-pointer"
                >
                  Local Udhar Register →
                </button>
                <button
                  type="button"
                  onClick={() => onSelectTab('aging-receivables')}
                  className="text-[11px] font-semibold text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  Aging Report →
                </button>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2 px-3 py-2.5 border-b border-cyan-400/12 bg-[#0b1633]/60 text-xs">
              <div>
                <div className="text-[10px] text-slate-400 uppercase font-semibold">
                  Monthly Customer Receivable
                </div>
                <div className="font-mono font-bold text-slate-100 mt-0.5">
                  {formatPKR(Number(cards.monthlyCustomerReceivable ?? cards.totalReceivables ?? 0))}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-amber-300 uppercase font-semibold">
                  Local Udhar Receivable
                </div>
                <div className="font-mono font-bold text-amber-300 mt-0.5">
                  {formatPKR(Number(cards.localUdharReceivable || 0))}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-emerald-300 uppercase font-semibold">
                  Grand Total Receivable
                </div>
                <div className="font-mono font-bold text-emerald-300 mt-0.5">
                  {formatPKR(
                    Number(
                      cards.grandTotalReceivable ??
                        Number(cards.totalReceivables || 0) + Number(cards.localUdharReceivable || 0)
                    )
                  )}
                </div>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-cyan-400/12 text-[10px] font-bold uppercase text-slate-400">
                    <th className="py-2 px-3">Code</th>
                    <th className="py-2 px-3">Customer</th>
                    <th className="py-2 px-3">Town / Contact</th>
                    <th className="py-2 px-3 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cyan-400/10">
                  {tables.outstandingCustomers.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-400">
                        No outstanding customer receivables.
                      </td>
                    </tr>
                  ) : (
                    tables.outstandingCustomers.map((c: any) => (
                      <tr
                        key={c.accountId}
                        onClick={() => onSelectTab('party-ledger')}
                        className="hover:bg-amber-500/10 cursor-pointer"
                      >
                        <td className="py-2 px-3 font-mono text-slate-400">{c.accountCode}</td>
                        <td className="py-2 px-3 font-semibold text-slate-200">
                          {c.customerName}
                        </td>
                        <td className="py-2 px-3 text-slate-400">
                          {c.city || c.mobile || c.phone || '—'}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-amber-300 tabular-nums">
                          {formatPKR(c.outstandingBalance)} Dr
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
