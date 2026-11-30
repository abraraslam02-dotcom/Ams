import React, { useMemo, useState } from 'react';
import {
  BarChart3,
  Layers,
  MapPin,
  RotateCcw,
  Award,
  TrendingUp,
  ArrowUpRight,
} from 'lucide-react';
import { NavTabId } from '../layout/Sidebar';
import { formatPKR } from '../../utils/formatters';

export type SalesChartMode = 'daily' | 'weekly' | 'monthly' | 'yearly';
export type ProfitChartMode = 'monthly' | 'daily' | 'byAccount' | 'byItem';

interface DashboardChartsProps {
  data: any;
  startDate: string;
  endDate: string;
  reducedMotion: boolean;
  onSelectTab: (tab: NavTabId) => void;
}

function formatShortCurrency(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(val / 1_000).toFixed(0)}k`;
  return `${Math.round(val)}`;
}

export const DashboardCharts: React.FC<DashboardChartsProps> = ({
  data,
  startDate,
  endDate,
  reducedMotion,
  onSelectTab,
}) => {
  const [salesMode, setSalesMode] = useState<SalesChartMode>('monthly');
  const [profitMode, setProfitMode] = useState<ProfitChartMode>('monthly');
  const [hoveredSalesIdx, setHoveredSalesIdx] = useState<number | null>(null);
  const [hoveredPvsIdx, setHoveredPvsIdx] = useState<number | null>(null);
  const [hoveredSvrIdx, setHoveredSvrIdx] = useState<number | null>(null);
  const [hoveredProfitIdx, setHoveredProfitIdx] = useState<number | null>(null);

  const cards = data?.summaryCards || {};

  const salesSeries: Array<{ label: string; sales: number; count: number }> = useMemo(() => {
    const selected = data?.salesGraph?.[salesMode] || [];
    if (selected.length > 0) return selected;
    if (salesMode === 'monthly' && (data?.salesGraph?.daily?.length || 0) > 0) {
      return data.salesGraph.daily;
    }
    return selected;
  }, [data, salesMode]);

  const townWiseSales: Array<{ townName: string; invoiceCount: number; totalSales: number }> =
    data?.townWiseSales || [];

  const purchaseVsSalesSeries: Array<{
    label: string;
    sales: number;
    purchases: number;
    netDifference: number;
  }> = data?.purchaseVsSales || [];

  const salesVsReturnsSeries: Array<{
    label: string;
    sales: number;
    returns: number;
    netSales: number;
    salesCount: number;
    returnsCount: number;
  }> = data?.salesVsReturns || [];

  const topSellingItems: Array<{
    itemId: number;
    itemCode: string;
    itemName: string;
    companyName?: string;
    unitsSold: number;
    invoiceCount: number;
    netRevenue: number;
    grossProfit: number;
  }> = data?.tables?.topSellingItems || [];

  const hasReliableCostData = Boolean(
    data?.profitAnalysis?.hasReliableCostData ?? cards?.hasReliableCostData
  );

  const profitSeries: Array<{
    label: string;
    revenue: number;
    cost: number;
    grossProfit: number;
    marginPercent: number;
    accountCode?: string;
    itemCode?: string;
    hasReliableCost?: boolean;
  }> = useMemo(() => data?.profitAnalysis?.[profitMode] || [], [data, profitMode]);

  const hasReliableMonthlyProfit = useMemo(() => {
    const monthly = data?.profitAnalysis?.monthly || [];
    return hasReliableCostData && monthly.some((m: any) => m.hasReliableCost !== false);
  }, [data, hasReliableCostData]);

  // SVG Trend Geometry for Sales Trend
  const salesGeometry = useMemo(() => {
    const width = 560;
    const height = 190;
    const padX = 28;
    const padTop = 18;
    const padBottom = 26;
    const plotW = width - padX * 2;
    const plotH = height - padTop - padBottom;
    const maxVal = Math.max(1, ...salesSeries.map((s) => Number(s.sales || 0)));

    const points = salesSeries.map((item, idx) => {
      const x =
        salesSeries.length === 1
          ? padX + plotW / 2
          : padX + (idx / (salesSeries.length - 1)) * plotW;
      const y = padTop + plotH - (Number(item.sales || 0) / maxVal) * plotH;
      return { x, y, ...item };
    });

    const linePath = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const areaPath =
      points.length > 0
        ? `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
        : '';

    return { width, height, padX, padTop, plotH, maxVal, points, linePath, areaPath };
  }, [salesSeries]);

  const maxTownVal = useMemo(
    () => Math.max(1, ...townWiseSales.map((t) => Number(t.totalSales || 0))),
    [townWiseSales]
  );
  const totalTownSales = useMemo(
    () => townWiseSales.reduce((acc, t) => acc + Number(t.totalSales || 0), 0),
    [townWiseSales]
  );

  const maxTopItemVal = useMemo(
    () => Math.max(1, ...topSellingItems.map((t) => Number(t.netRevenue || 0))),
    [topSellingItems]
  );

  const maxPvSVal = useMemo(
    () =>
      Math.max(
        1,
        ...purchaseVsSalesSeries.map((r) => Math.max(Number(r.sales || 0), Number(r.purchases || 0)))
      ),
    [purchaseVsSalesSeries]
  );

  const maxSvRVal = useMemo(
    () =>
      Math.max(
        1,
        ...salesVsReturnsSeries.map((r) => Math.max(Number(r.sales || 0), Number(r.returns || 0)))
      ),
    [salesVsReturnsSeries]
  );

  const maxProfitVal = useMemo(
    () =>
      Math.max(
        1,
        ...profitSeries.map((r) =>
          Math.max(Math.abs(Number(r.revenue || 0)), Math.abs(Number(r.grossProfit || 0)))
        )
      ),
    [profitSeries]
  );

  const glassPanelClass =
    'relative rounded-2xl bg-[#0b1530]/85 backdrop-blur-md border border-cyan-400/18 shadow-[0_20px_45px_-22px_rgba(6,182,212,0.35),inset_0_1px_0_0_rgba(165,243,252,0.14)] overflow-hidden flex flex-col';

  const transitionCls = reducedMotion ? '' : 'transition-all duration-300';

  return (
    <div className="space-y-4">
      {/* ROW 1: Monthly Sales Trend + Purchase vs Sales */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* 1. Monthly Sales Trend */}
        <div className={glassPanelClass}>
          <div className="px-4 py-3.5 border-b border-cyan-400/12 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-7 h-7 rounded-lg bg-cyan-500/15 border border-cyan-400/30 text-cyan-300 flex items-center justify-center">
                  <BarChart3 className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-bold text-slate-100 tracking-tight">
                  Monthly Sales Trend
                </h3>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
                Confirmed revenue trajectory · {salesMode.toUpperCase()}
              </p>
            </div>

            <div className="flex items-center bg-[#071024] p-0.5 rounded-lg border border-cyan-400/20">
              {(
                [
                  { id: 'monthly', label: 'Monthly' },
                  { id: 'daily', label: 'Daily' },
                  { id: 'weekly', label: 'Weekly' },
                  { id: 'yearly', label: 'Yearly' },
                ] as Array<{ id: SalesChartMode; label: string }>
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setSalesMode(m.id);
                    setHoveredSalesIdx(null);
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${transitionCls} ${
                    salesMode === m.id
                      ? 'bg-gradient-to-r from-blue-600 to-cyan-500 text-white shadow-[0_0_14px_rgba(34,211,238,0.35)]'
                      : 'text-slate-400 hover:text-cyan-200'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between min-h-[275px]">
            {salesSeries.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-slate-400 text-xs py-10">
                <BarChart3 className="w-8 h-8 mb-2 stroke-1 text-cyan-500/40" />
                <span>No confirmed sales recorded for this timeframe.</span>
              </div>
            ) : (
              <>
                <div className="relative w-full">
                  {hoveredSalesIdx !== null && salesGeometry.points[hoveredSalesIdx] && (
                    <div className="mb-2 px-3 py-1.5 rounded-lg bg-[#060d20]/95 border border-cyan-400/35 flex items-center justify-between text-xs shadow-lg">
                      <span className="font-mono font-semibold text-cyan-300">
                        {salesGeometry.points[hoveredSalesIdx].label}
                      </span>
                      <span className="text-slate-400 font-mono">
                        {salesGeometry.points[hoveredSalesIdx].count} invoices
                      </span>
                      <span className="font-mono font-bold text-white tabular-nums">
                        {formatPKR(salesGeometry.points[hoveredSalesIdx].sales)}
                      </span>
                    </div>
                  )}

                  <svg
                    viewBox={`0 0 ${salesGeometry.width} ${salesGeometry.height}`}
                    className="w-full h-48 overflow-visible"
                    role="img"
                    aria-label="Sales Trend Chart"
                  >
                    <defs>
                      <linearGradient id="amsSalesAreaGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.42" />
                        <stop offset="65%" stopColor="#2563eb" stopOpacity="0.14" />
                        <stop offset="100%" stopColor="#060b19" stopOpacity="0.0" />
                      </linearGradient>
                      <linearGradient id="amsSalesLineGrad" x1="0" y1="0" x2="1" y2="0">
                        <stop offset="0%" stopColor="#3b82f6" />
                        <stop offset="50%" stopColor="#22d3ee" />
                        <stop offset="100%" stopColor="#38bdf8" />
                      </linearGradient>
                    </defs>

                    {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                      const y = salesGeometry.padTop + salesGeometry.plotH * (1 - ratio);
                      return (
                        <g key={ratio}>
                          <line
                            x1={salesGeometry.padX}
                            x2={salesGeometry.width - salesGeometry.padX}
                            y1={y}
                            y2={y}
                            stroke="rgba(148,163,184,0.12)"
                            strokeDasharray="3 4"
                          />
                          {ratio > 0 && (
                            <text
                              x={salesGeometry.padX - 4}
                              y={y + 3}
                              textAnchor="end"
                              className="fill-slate-500 text-[9px] font-mono"
                            >
                              {formatShortCurrency(salesGeometry.maxVal * ratio)}
                            </text>
                          )}
                        </g>
                      );
                    })}

                    {salesGeometry.areaPath && (
                      <path d={salesGeometry.areaPath} fill="url(#amsSalesAreaGrad)" />
                    )}

                    {salesGeometry.linePath && (
                      <path
                        d={salesGeometry.linePath}
                        fill="none"
                        stroke="url(#amsSalesLineGrad)"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}

                    {salesGeometry.points.map((pt, idx) => {
                      const isActive = hoveredSalesIdx === idx;
                      const showXTick =
                        salesGeometry.points.length <= 8 ||
                        idx === 0 ||
                        idx === salesGeometry.points.length - 1 ||
                        idx % Math.ceil(salesGeometry.points.length / 6) === 0;
                      return (
                        <g
                          key={`${pt.label}-${idx}`}
                          onMouseEnter={() => setHoveredSalesIdx(idx)}
                          onMouseLeave={() => setHoveredSalesIdx(null)}
                          className="cursor-pointer"
                        >
                          <line
                            x1={pt.x}
                            x2={pt.x}
                            y1={salesGeometry.padTop}
                            y2={salesGeometry.padTop + salesGeometry.plotH}
                            stroke={isActive ? 'rgba(34,211,238,0.45)' : 'transparent'}
                            strokeWidth="1"
                          />
                          <circle
                            cx={pt.x}
                            cy={pt.y}
                            r={isActive ? 6 : 3.5}
                            fill={isActive ? '#22d3ee' : '#0b1530'}
                            stroke={isActive ? '#e0f2fe' : '#22d3ee'}
                            strokeWidth="2"
                          />
                          {showXTick && (
                            <text
                              x={pt.x}
                              y={salesGeometry.height - 6}
                              textAnchor="middle"
                              className="fill-slate-400 text-[9px] font-mono"
                            >
                              {pt.label.length > 7 ? pt.label.slice(5) : pt.label}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                </div>

                <div className="mt-3 pt-3 border-t border-cyan-400/12 flex items-center justify-between text-xs">
                  <span className="text-slate-400 font-medium">
                    Series Total ({salesSeries.length} periods)
                  </span>
                  <span className="font-mono font-bold text-cyan-300 tabular-nums">
                    {formatPKR(salesSeries.reduce((acc, r) => acc + Number(r.sales || 0), 0))}
                  </span>
                </div>
              </>
            )}
          </div>
        </div>

        {/* 2. Purchase vs Sales */}
        <div className={glassPanelClass}>
          <div className="px-4 py-3.5 border-b border-cyan-400/12 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-7 h-7 rounded-lg bg-blue-500/15 border border-blue-400/30 text-blue-300 flex items-center justify-center">
                  <Layers className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-bold text-slate-100 tracking-tight">
                  Purchase vs Sales
                </h3>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 font-mono">
                {startDate} to {endDate}
              </p>
            </div>

            <div className="flex items-center gap-3 text-[11px] font-mono">
              <span className="flex items-center gap-1.5 text-cyan-300">
                <span className="w-2.5 h-2.5 rounded-xs bg-cyan-400 inline-block" />
                Sales: {formatShortCurrency(Number(cards.periodSales || 0))}
              </span>
              <span className="flex items-center gap-1.5 text-blue-300">
                <span className="w-2.5 h-2.5 rounded-xs bg-blue-500 inline-block" />
                Purchases: {formatShortCurrency(Number(cards.periodPurchases || 0))}
              </span>
            </div>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between min-h-[275px]">
            {purchaseVsSalesSeries.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-slate-400 text-xs py-10">
                <Layers className="w-8 h-8 mb-2 stroke-1 text-blue-500/40" />
                <span>No sales or purchase activity found in the selected period.</span>
              </div>
            ) : (
              <>
                {hoveredPvsIdx !== null && purchaseVsSalesSeries[hoveredPvsIdx] && (
                  <div className="mb-2 px-3 py-1.5 rounded-lg bg-[#060d20]/95 border border-blue-400/35 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-mono font-semibold text-slate-200">
                      {purchaseVsSalesSeries[hoveredPvsIdx].label}
                    </span>
                    <span className="font-mono text-cyan-300 tabular-nums">
                      Sales {formatPKR(purchaseVsSalesSeries[hoveredPvsIdx].sales)}
                    </span>
                    <span className="font-mono text-blue-300 tabular-nums">
                      Purchase {formatPKR(purchaseVsSalesSeries[hoveredPvsIdx].purchases)}
                    </span>
                  </div>
                )}

                <div className="flex items-end gap-1.5 h-44 pt-2 pb-1 overflow-x-auto">
                  {purchaseVsSalesSeries.slice(-14).map((row, idx) => {
                    const sH =
                      row.sales > 0 ? Math.max(6, Math.round((row.sales / maxPvSVal) * 100)) : 2;
                    const pH =
                      row.purchases > 0
                        ? Math.max(6, Math.round((row.purchases / maxPvSVal) * 100))
                        : 2;
                    return (
                      <div
                        key={row.label}
                        onMouseEnter={() => setHoveredPvsIdx(idx)}
                        onMouseLeave={() => setHoveredPvsIdx(null)}
                        className="flex-1 min-w-[26px] h-full flex flex-col items-center justify-end gap-1 group cursor-pointer"
                      >
                        <div className="w-full flex-1 flex items-end justify-center gap-1 px-0.5">
                          <div
                            className={`w-2.5 sm:w-3 rounded-t-sm bg-gradient-to-t from-cyan-600 to-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.28)] ${transitionCls}`}
                            style={{ height: `${sH}%` }}
                            title={`Sales: ${formatPKR(row.sales)}`}
                          />
                          <div
                            className={`w-2.5 sm:w-3 rounded-t-sm bg-gradient-to-t from-blue-700 to-blue-400 shadow-[0_0_10px_rgba(59,130,246,0.28)] ${transitionCls}`}
                            style={{ height: `${pH}%` }}
                            title={`Purchases: ${formatPKR(row.purchases)}`}
                          />
                        </div>
                        <span className="text-[9px] font-mono text-slate-400 group-hover:text-cyan-200 truncate max-w-full">
                          {row.label.slice(5)}
                        </span>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-3 pt-3 border-t border-cyan-400/12 flex items-center justify-between text-xs">
                  <span className="text-slate-400 font-medium">Net Sales vs Purchase Spread</span>
                  <span
                    className={`font-mono font-bold tabular-nums ${
                      Number(cards.periodSales || 0) - Number(cards.periodPurchases || 0) >= 0
                        ? 'text-cyan-300'
                        : 'text-amber-300'
                    }`}
                  >
                    {formatPKR(Number(cards.periodSales || 0) - Number(cards.periodPurchases || 0))}
                  </span>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* ROW 2: Town-wise Sales + Sales vs Returns + Top 10 Selling Items */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 3. Town-wise Sales */}
        <div className={glassPanelClass}>
          <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div className="flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-cyan-500/15 border border-cyan-400/30 text-cyan-300 flex items-center justify-center">
                <MapPin className="w-4 h-4" />
              </span>
              <div>
                <h3 className="text-xs font-bold text-slate-100 uppercase tracking-wider">
                  Town-wise Sales
                </h3>
                <p className="text-[10px] text-slate-400 font-mono">Territory distribution</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectTab('crosstab-analytics')}
              className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-0.5 cursor-pointer"
            >
              <span>Pivot</span>
              <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between">
            {townWiseSales.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                No town-wise sales in selected period.
              </div>
            ) : (
              <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                {townWiseSales.map((town) => {
                  const pct = Math.max(4, Math.round((town.totalSales / maxTownVal) * 100));
                  const share =
                    totalTownSales > 0 ? ((town.totalSales / totalTownSales) * 100).toFixed(1) : '0.0';
                  return (
                    <div key={town.townName} className="space-y-1">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="font-semibold text-slate-200 truncate">
                          {town.townName}
                        </span>
                        <span className="font-mono text-[11px] text-cyan-300 tabular-nums shrink-0">
                          {formatPKR(town.totalSales)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2 bg-[#071024] rounded-full overflow-hidden border border-cyan-400/10">
                          <div
                            className={`h-full rounded-full bg-gradient-to-r from-blue-500 via-cyan-400 to-sky-300 ${transitionCls}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="text-[10px] font-mono text-slate-400 w-16 text-right tabular-nums">
                          {share}% · {town.invoiceCount}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* 4. Sales vs Returns */}
        <div className={glassPanelClass}>
          <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div className="flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-amber-500/15 border border-amber-400/30 text-amber-300 flex items-center justify-center">
                <RotateCcw className="w-4 h-4" />
              </span>
              <div>
                <h3 className="text-xs font-bold text-slate-100 uppercase tracking-wider">
                  Sales vs Returns
                </h3>
                <p className="text-[10px] text-slate-400 font-mono">
                  Period Returns: {formatPKR(Number(cards.periodSalesReturns || 0))}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectTab('sales-return-register')}
              className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-0.5 cursor-pointer"
            >
              <span>Returns</span>
              <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between">
            {salesVsReturnsSeries.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                No sales or return records available.
              </div>
            ) : (
              <>
                {hoveredSvrIdx !== null && salesVsReturnsSeries[hoveredSvrIdx] && (
                  <div className="mb-2 px-2.5 py-1 rounded-lg bg-[#060d20]/95 border border-cyan-400/30 flex items-center justify-between text-[11px] font-mono">
                    <span className="text-slate-200">{salesVsReturnsSeries[hoveredSvrIdx].label}</span>
                    <span className="text-cyan-300">
                      S: {formatShortCurrency(salesVsReturnsSeries[hoveredSvrIdx].sales)}
                    </span>
                    <span className="text-rose-300">
                      R: {formatShortCurrency(salesVsReturnsSeries[hoveredSvrIdx].returns)}
                    </span>
                  </div>
                )}
                <div className="space-y-2.5 max-h-60 overflow-y-auto pr-1">
                  {salesVsReturnsSeries.slice(-8).map((row, idx) => {
                    const sPct =
                      row.sales > 0 ? Math.max(4, Math.round((row.sales / maxSvRVal) * 100)) : 0;
                    const rPct =
                      row.returns > 0 ? Math.max(4, Math.round((row.returns / maxSvRVal) * 100)) : 0;
                    return (
                      <div
                        key={row.label}
                        onMouseEnter={() => setHoveredSvrIdx(idx)}
                        onMouseLeave={() => setHoveredSvrIdx(null)}
                        className="space-y-1 cursor-pointer"
                      >
                        <div className="flex items-center justify-between text-[11px] font-mono">
                          <span className="text-slate-300 font-semibold">{row.label}</span>
                          <span className="text-slate-400 tabular-nums">
                            <span className="text-cyan-300">{formatPKR(row.sales)}</span>
                            {' · '}
                            <span className="text-rose-300">-{formatPKR(row.returns)}</span>
                          </span>
                        </div>
                        <div className="space-y-1">
                          <div className="w-full h-1.5 bg-[#071024] rounded-full overflow-hidden">
                            <div
                              className={`h-full bg-gradient-to-r from-blue-500 to-cyan-400 rounded-full ${transitionCls}`}
                              style={{ width: `${sPct}%` }}
                            />
                          </div>
                          {row.returns > 0 && (
                            <div className="w-full h-1.5 bg-[#071024] rounded-full overflow-hidden">
                              <div
                                className={`h-full bg-gradient-to-r from-rose-600 to-amber-400 rounded-full ${transitionCls}`}
                                style={{ width: `${rPct}%` }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>

        {/* 5. Top 10 Selling Items */}
        <div className={glassPanelClass}>
          <div className="px-4 py-3 border-b border-cyan-400/12 flex items-center justify-between bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div className="flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-blue-500/15 border border-blue-400/30 text-cyan-300 flex items-center justify-center">
                <Award className="w-4 h-4" />
              </span>
              <div>
                <h3 className="text-xs font-bold text-slate-100 uppercase tracking-wider">
                  Top 10 Selling Items
                </h3>
                <p className="text-[10px] text-slate-400 font-mono">By net sales revenue</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onSelectTab('sales-item-wise')}
              className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-0.5 cursor-pointer"
            >
              <span>Report</span>
              <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between">
            {topSellingItems.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                No item sales in selected period.
              </div>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {topSellingItems.map((item, idx) => {
                  const pct = Math.max(4, Math.round((item.netRevenue / maxTopItemVal) * 100));
                  return (
                    <div key={`${item.itemId}-${idx}`} className="space-y-1">
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span className="text-slate-200 font-medium truncate">
                          <span className="font-mono text-cyan-400 mr-1.5">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          {item.itemName}
                        </span>
                        <span className="font-mono font-bold text-cyan-200 tabular-nums shrink-0">
                          {formatPKR(item.netRevenue)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-1.5 bg-[#071024] rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full bg-gradient-to-r from-indigo-500 via-blue-500 to-cyan-400 ${transitionCls}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="text-[10px] font-mono text-slate-400 shrink-0 tabular-nums">
                          {item.unitsSold} u
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ROW 3: Monthly Profit Trend (Rendered STRICTLY when reliable cost data exists) */}
      {hasReliableMonthlyProfit && (
        <div className={glassPanelClass}>
          <div className="px-4 py-3.5 border-b border-cyan-400/12 flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-[#0e1c3f]/70 to-transparent">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 text-emerald-300 flex items-center justify-center">
                <TrendingUp className="w-4 h-4" />
              </span>
              <div>
                <h3 className="text-sm font-bold text-slate-100 tracking-tight">
                  Monthly Profit Trend & Verified Gross Margin
                </h3>
                <p className="text-[11px] text-slate-400">
                  Derived strictly from recorded batch/item purchase cost, net taxable sales, and returns
                </p>
              </div>
            </div>

            <div className="flex items-center bg-[#071024] p-0.5 rounded-lg border border-cyan-400/20">
              {(
                [
                  { id: 'monthly', label: 'Monthly Profit' },
                  { id: 'daily', label: 'Daily Profit' },
                  { id: 'byAccount', label: 'Account-wise' },
                  { id: 'byItem', label: 'Item-wise' },
                ] as Array<{ id: ProfitChartMode; label: string }>
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setProfitMode(m.id);
                    setHoveredProfitIdx(null);
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${transitionCls} ${
                    profitMode === m.id
                      ? 'bg-gradient-to-r from-teal-600 to-cyan-500 text-white shadow-[0_0_12px_rgba(20,184,166,0.35)]'
                      : 'text-slate-400 hover:text-cyan-200'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-4 space-y-4">
            {/* Period Verified KPI Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-[#071024]/85 border border-cyan-400/15">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Period Net Revenue
                </span>
                <div className="text-sm font-bold font-mono text-slate-100 mt-1 tabular-nums">
                  {formatPKR(Number(cards.periodNetRevenue || 0))}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-[#071024]/85 border border-cyan-400/15">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Verified COGS
                </span>
                <div className="text-sm font-bold font-mono text-blue-200 mt-1 tabular-nums">
                  {formatPKR(Number(cards.periodCostOfGoods || 0))}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-teal-950/40 border border-teal-400/25">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-teal-300">
                  Verified Gross Profit
                </span>
                <div className="text-sm font-extrabold font-mono text-teal-200 mt-1 tabular-nums">
                  {formatPKR(Number(cards.periodGrossProfit || 0))}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-[#071024]/85 border border-cyan-400/15">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Gross Margin %
                </span>
                <div className="text-sm font-bold font-mono text-cyan-300 mt-1 tabular-nums">
                  {Number(cards.periodNetRevenue || 0) > 0
                    ? `${((Number(cards.periodGrossProfit || 0) / Number(cards.periodNetRevenue || 1)) * 100).toFixed(2)}%`
                    : '0.00%'}
                </div>
              </div>
            </div>

            {profitSeries.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                No profit records found for the selected period.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-cyan-400/15 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      <th className="py-2 px-3">
                        {profitMode === 'byAccount'
                          ? 'Customer / Account'
                          : profitMode === 'byItem'
                          ? 'Medicine / Item'
                          : 'Period'}
                      </th>
                      <th className="py-2 px-3 text-right">Net Revenue</th>
                      <th className="py-2 px-3 text-right">Actual Cost</th>
                      <th className="py-2 px-3 text-right">Gross Profit</th>
                      <th className="py-2 px-3 text-right">Margin %</th>
                      <th className="py-2 px-3 w-44">Profit Depth</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-cyan-400/10">
                    {profitSeries.map((row, idx) => {
                      const barPct = Math.max(
                        3,
                        Math.min(100, Math.round((Math.abs(row.grossProfit) / maxProfitVal) * 100))
                      );
                      const isHovered = hoveredProfitIdx === idx;
                      return (
                        <tr
                          key={`${row.label}-${idx}`}
                          onMouseEnter={() => setHoveredProfitIdx(idx)}
                          onMouseLeave={() => setHoveredProfitIdx(null)}
                          className={`${isHovered ? 'bg-cyan-500/10' : 'hover:bg-cyan-500/5'} ${transitionCls}`}
                        >
                          <td className="py-2 px-3 font-semibold text-slate-200">
                            <span className="truncate">{row.label}</span>
                            {(row.accountCode || row.itemCode) && (
                              <span className="ml-2 font-mono text-[10px] text-cyan-400/80">
                                · {row.accountCode || row.itemCode}
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-300 tabular-nums">
                            {formatPKR(row.revenue)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-400 tabular-nums">
                            {formatPKR(row.cost)}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono font-bold tabular-nums ${
                              row.grossProfit >= 0 ? 'text-teal-300' : 'text-rose-300'
                            }`}
                          >
                            {formatPKR(row.grossProfit)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-cyan-200 tabular-nums">
                            {row.marginPercent}%
                          </td>
                          <td className="py-2 px-3">
                            <div className="w-full h-2 bg-[#071024] rounded-full overflow-hidden border border-cyan-400/10">
                              <div
                                className={`h-full rounded-full ${transitionCls} ${
                                  row.grossProfit >= 0
                                    ? 'bg-gradient-to-r from-teal-500 to-cyan-400'
                                    : 'bg-gradient-to-r from-rose-600 to-amber-500'
                                }`}
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default DashboardCharts;
