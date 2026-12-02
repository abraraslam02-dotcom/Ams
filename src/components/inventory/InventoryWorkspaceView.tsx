import React, { useState } from 'react';
import {
  Boxes,
  FileSpreadsheet,
  Layers,
  Clock,
  ShieldAlert,
  AlertTriangle,
  Sliders,
  ArrowRightLeft,
  CheckCircle2,
  Calendar,
} from 'lucide-react';
import { StockOverviewView } from './StockOverviewView';
import { StockDatasheetView } from './StockDatasheetView';
import { CurrentStockView } from './CurrentStockView';
import { ExpiryManagementView } from './ExpiryManagementView';
import { LowStockView } from './LowStockView';
import { StockAdjustmentView } from './StockAdjustmentView';
import { StockTransferView } from './StockTransferView';
import { StockLedgerView } from './StockLedgerView';
import { PhysicalVerificationView } from './PhysicalVerificationView';
import { CompanyStockStatementView } from './CompanyStockStatementView';
import { DetailedItemStockReportView } from './DetailedItemStockReportView';
import { VariantReportsView } from './VariantReportsView';
import { CompanyProductOrderView } from '../reports/CompanyProductOrderView';

export type InventorySubTab =
  | 'inv-overview'
  | 'inv-current'
  | 'inv-stock-statement'
  | 'inv-detailed-stock'
  | 'inv-datasheet'
  | 'inv-expiry'
  | 'inv-near-expiry'
  | 'inv-expired'
  | 'inv-low-stock'
  | 'inv-company-product-order'
  | 'inv-adjustment'
  | 'inv-transfer'
  | 'inv-ledger'
  | 'inv-verification'
  | 'inv-variant-reports';

interface InventoryWorkspaceViewProps {
  initialSubTab?: InventorySubTab;
  onSubTabChange?: (tab: InventorySubTab) => void;
}

export const InventoryWorkspaceView: React.FC<InventoryWorkspaceViewProps> = ({
  initialSubTab = 'inv-overview',
  onSubTabChange,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<InventorySubTab>(initialSubTab);

  // Sync if prop changes
  React.useEffect(() => {
    if (initialSubTab && initialSubTab !== activeSubTab) {
      setActiveSubTab(initialSubTab);
    }
  }, [initialSubTab]);

  const handleSelectTab = (tab: InventorySubTab) => {
    setActiveSubTab(tab);
    onSubTabChange?.(tab);
  };

  const tabs: Array<{ id: InventorySubTab; label: string; icon: React.FC<{ className?: string }> }> = [
    { id: 'inv-overview', label: 'Stock Overview', icon: Boxes },
    { id: 'inv-current', label: 'Item Stock Report', icon: Layers },
    { id: 'inv-stock-statement', label: 'Company Stock Statement', icon: FileSpreadsheet },
    { id: 'inv-detailed-stock', label: 'Detailed Stock & Txns', icon: FileSpreadsheet },
    { id: 'inv-datasheet', label: 'Batch-wise Stock', icon: FileSpreadsheet },
    { id: 'inv-expiry', label: 'Expiry Management', icon: Clock },
    { id: 'inv-near-expiry', label: 'Near Expiry Items', icon: Clock },
    { id: 'inv-expired', label: 'Expired Items', icon: ShieldAlert },
    { id: 'inv-low-stock', label: '45-Day Demand & Low Stock', icon: AlertTriangle },
    { id: 'inv-company-product-order', label: 'Company Product Order', icon: FileSpreadsheet },
    { id: 'inv-adjustment', label: 'Stock Adjustment', icon: Sliders },
    { id: 'inv-transfer', label: 'Stock Transfer', icon: ArrowRightLeft },
    { id: 'inv-ledger', label: 'Item Log / Ledger', icon: Calendar },
    { id: 'inv-verification', label: 'Physical Stock Adjustment', icon: CheckCircle2 },
    { id: 'inv-variant-reports', label: 'Variant Stock & Reports', icon: Layers },
  ];

  return (
    <div className="space-y-3 font-sans">
      {/* Top Quick-Navigation Sub-Tabs Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-lg p-1.5 flex items-center gap-1 overflow-x-auto shadow-xs select-none print:hidden">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeSubTab === tab.id;

          return (
            <button
              key={tab.id}
              onClick={() => handleSelectTab(tab.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold whitespace-nowrap transition-all cursor-pointer ${
                isActive
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Render Active View */}
      {activeSubTab === 'inv-overview' && (
        <StockOverviewView onNavigateSubTab={(id) => handleSelectTab(id as InventorySubTab)} />
      )}
      {activeSubTab === 'inv-current' && <CurrentStockView />}
      {activeSubTab === 'inv-stock-statement' && <CompanyStockStatementView />}
      {activeSubTab === 'inv-detailed-stock' && <DetailedItemStockReportView />}
      {activeSubTab === 'inv-datasheet' && <StockDatasheetView />}
      {activeSubTab === 'inv-expiry' && <ExpiryManagementView initialFilter="ALL" />}
      {activeSubTab === 'inv-near-expiry' && (
        <ExpiryManagementView initialFilter="30_DAYS" />
      )}
      {activeSubTab === 'inv-expired' && (
        <ExpiryManagementView initialFilter="EXPIRED" />
      )}
      {activeSubTab === 'inv-low-stock' && <LowStockView />}
      {activeSubTab === 'inv-company-product-order' && <CompanyProductOrderView />}
      {activeSubTab === 'inv-adjustment' && <StockAdjustmentView />}
      {activeSubTab === 'inv-transfer' && <StockTransferView />}
      {activeSubTab === 'inv-ledger' && <StockLedgerView />}
      {activeSubTab === 'inv-verification' && <PhysicalVerificationView />}
      {activeSubTab === 'inv-variant-reports' && <VariantReportsView />}
    </div>
  );
};

