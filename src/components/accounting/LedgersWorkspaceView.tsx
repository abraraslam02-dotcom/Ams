import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  BookOpen,
  Search,
  RefreshCw,
  Printer,
  Download,
  Users,
  Truck,
  Wallet,
  Landmark,
  FileText,
  X,
  ArrowLeft,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  AlertTriangle,
  CheckCircle2,
  Trash2,
  Cloud,
} from 'lucide-react';
import { api } from '../../services/api';
import {
  DetailedAccountLedger,
  LedgerDuplicateScanResult,
  LedgerEntryRow,
} from '../../types/accounting';
import { useAuth } from '../../context/AuthContext';
import { useFirebase } from '../../context/FirebaseContext';
import { PrintDocumentHeader } from '../common/PrintDocumentHeader';
import { printReportDocument } from '../../utils/printEngine';
import { WhatsAppSendButton } from '../common/WhatsAppSendButton';
import { ReportZoomWrapper } from '../common/PreviewZoomControls';
import {
  computeElapsedDays,
  formatAppDate,
  formatDateRange,
  getPakistanDateISO,
} from '../../utils/formatters';

export type LedgerWorkspaceTab =
  | 'customer'
  | 'supplier'
  | 'general'
  | 'cash-book'
  | 'bank-book';

type DaysSortOrder = 'chronological' | 'desc' | 'asc';
type DaysFilterPreset = 'all' | '0' | '0-7' | '8-30' | '31-60' | '61-90' | '90+' | 'custom';

interface LedgersWorkspaceViewProps {
  initialTab?: LedgerWorkspaceTab;
  initialAccountId?: number | null;
  preselectSeq?: number;
  onBackToCashbook?: () => void;
}

export const LedgersWorkspaceView: React.FC<LedgersWorkspaceViewProps> = ({
  initialTab = 'customer',
  initialAccountId = null,
  preselectSeq = 0,
  onBackToCashbook,
}) => {
  const [activeTab, setActiveTab] = useState<LedgerWorkspaceTab>(initialTab);
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    initialAccountId ? String(initialAccountId) : ''
  );
  const [accountOptions, setAccountOptions] = useState<any[]>([]);
  const [accountFilterSearch, setAccountFilterSearch] = useState('');
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [highlightedAccountIdx, setHighlightedAccountIdx] = useState(0);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [txSearch, setTxSearch] = useState('');
  const [asOfDateIso, setAsOfDateIso] = useState<string>(() => getPakistanDateISO());
  const [daysSort, setDaysSort] = useState<DaysSortOrder>('chronological');
  const [daysFilterPreset, setDaysFilterPreset] = useState<DaysFilterPreset>('all');
  const [daysMinFilter, setDaysMinFilter] = useState<string>('');
  const [daysMaxFilter, setDaysMaxFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [ledger, setLedger] = useState<DetailedAccountLedger | null>(null);
  const [dailyCashSummary, setDailyCashSummary] = useState<any[]>([]);
  const [dupModalOpen, setDupModalOpen] = useState(false);
  const [dupSearchQuery, setDupSearchQuery] = useState('');
  const [dupScope, setDupScope] = useState<'all' | 'selected'>('all');
  const [dupScanning, setDupScanning] = useState(false);
  const [dupScanResult, setDupScanResult] = useState<LedgerDuplicateScanResult | null>(null);
  const [dupSelectedJeIds, setDupSelectedJeIds] = useState<number[]>([]);
  const [dupConfirmResolve, setDupConfirmResolve] = useState(false);
  const [dupResolving, setDupResolving] = useState(false);
  const [dupError, setDupError] = useState<string | null>(null);
  const [dupSuccessMsg, setDupSuccessMsg] = useState<string | null>(null);
  const { isSuperAdmin, user } = useAuth();
  const { firebaseUser, fetchCloudSyncBatchesForInspection } = useFirebase();
  const canManageDuplicates = isSuperAdmin || user?.role === 'Administrator';
  const printableAreaRef = useRef<HTMLDivElement>(null);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const ledgerRequestIdRef = useRef<number>(0);
  const accountOptionsLoadedTabRef = useRef<string>('');

  const isPartyLedger = activeTab === 'customer' || activeTab === 'supplier';

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, preselectSeq]);

  useEffect(() => {
    if (initialAccountId) {
      setSelectedAccountId(String(initialAccountId));
      setAccountFilterSearch('');
      setSearchDropdownOpen(false);
    }
  }, [initialAccountId, preselectSeq]);

  useEffect(() => {
    const onOutsideClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutsideClick);
    return () => document.removeEventListener('mousedown', onOutsideClick);
  }, []);

  const filterAccountsList = useCallback((list: any[], rawTerm: string) => {
    const term = rawTerm.trim().toLowerCase();
    if (!term) return list;
    const tokens = term.split(/\s+/).filter(Boolean);
    const matched = list.filter((a) => {
      const hay = `${a.account_code || ''} ${a.account_name || ''} ${a.phone || ''} ${a.city || ''}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
    // Rank exact code/name match first, then prefix match, then contains
    return matched.sort((a, b) => {
      const aCode = String(a.account_code || '').toLowerCase();
      const bCode = String(b.account_code || '').toLowerCase();
      const aName = String(a.account_name || '').toLowerCase();
      const bName = String(b.account_name || '').toLowerCase();
      const aExact = aCode === term || aName === term ? 0 : aName.startsWith(term) || aCode.startsWith(term) ? 1 : 2;
      const bExact = bCode === term || bName === term ? 0 : bName.startsWith(term) || bCode.startsWith(term) ? 1 : 2;
      if (aExact !== bExact) return aExact - bExact;
      return aName.localeCompare(bName);
    });
  }, []);

  const filteredAccountOptions = useMemo(
    () => filterAccountsList(accountOptions, accountFilterSearch),
    [accountOptions, accountFilterSearch, filterAccountsList]
  );

  const hasSearchNoMatch =
    accountFilterSearch.trim().length > 0 &&
    accountOptions.length > 0 &&
    filteredAccountOptions.length === 0;

  const loadLedgerData = useCallback(async () => {
    const requestId = ++ledgerRequestIdRef.current;
    setAsOfDateIso(getPakistanDateISO());

    // If user typed a search query that matches zero accounts, never fall back to a stale or default account
    if (hasSearchNoMatch) {
      setLedger(null);
      setDailyCashSummary([]);
      setLoading(false);
      return;
    }

    // Immediately clear stale ledger if switching to a different account ID
    setLedger((prev) => {
      if (!prev) return null;
      if (selectedAccountId && String(prev.account?.id) !== String(selectedAccountId)) {
        return null;
      }
      if (!selectedAccountId && accountOptionsLoadedTabRef.current !== activeTab) {
        return null;
      }
      return prev;
    });
    setLoading(true);

    try {
      const params = {
        accountId: selectedAccountId || undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        q: txSearch || undefined,
      };

      let res: any = null;
      let optionsList: any[] = [];

      if (activeTab === 'customer') {
        res = await api.getCustomerLedger(params);
        optionsList = res?.customers || [];
      } else if (activeTab === 'supplier') {
        res = await api.getSupplierLedger(params);
        optionsList = res?.suppliers || [];
      } else if (activeTab === 'general') {
        res = await api.getGeneralLedger(params);
        optionsList = res?.accounts || [];
      } else if (activeTab === 'cash-book') {
        res = await api.getCashBook(params);
        optionsList = res?.cashAccounts || [];
      } else if (activeTab === 'bank-book') {
        res = await api.getBankBook(params);
        optionsList = res?.bankAccounts || [];
      }

      // Discard stale out-of-order async responses
      if (requestId !== ledgerRequestIdRef.current) return;

      accountOptionsLoadedTabRef.current = activeTab;
      setAccountOptions(optionsList);
      setLedger(res?.ledger || null);
      if (activeTab === 'cash-book') {
        setDailyCashSummary(res?.dailySummary || []);
      } else {
        setDailyCashSummary([]);
      }
      if (!selectedAccountId && res?.ledger?.account?.id) {
        setSelectedAccountId(String(res.ledger.account.id));
      }
    } catch (err) {
      if (requestId !== ledgerRequestIdRef.current) return;
      console.error('Error loading ledger:', err);
      setLedger(null);
    } finally {
      if (requestId === ledgerRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, [activeTab, selectedAccountId, startDate, endDate, txSearch, hasSearchNoMatch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      loadLedgerData();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [loadLedgerData]);

  const handleTabSwitch = (tab: LedgerWorkspaceTab) => {
    ledgerRequestIdRef.current += 1;
    setActiveTab(tab);
    setSelectedAccountId('');
    setAccountFilterSearch('');
    setSearchDropdownOpen(false);
    setHighlightedAccountIdx(0);
    setDaysSort('chronological');
    setDaysFilterPreset('all');
    setDaysMinFilter('');
    setDaysMaxFilter('');
    setLedger(null);
    setDailyCashSummary([]);
  };

  const handleSelectAccountById = (accountIdStr: string) => {
    if (accountIdStr !== selectedAccountId) {
      setLedger(null);
      setDailyCashSummary([]);
      setSelectedAccountId(accountIdStr);
    }
  };

  const handleAccountSearchChange = (value: string) => {
    setAccountFilterSearch(value);
    setSearchDropdownOpen(true);
    setHighlightedAccountIdx(0);

    const matches = filterAccountsList(accountOptions, value);
    if (matches.length > 0) {
      const nextId = String(matches[0].id);
      if (nextId !== selectedAccountId) {
        setLedger(null);
        setDailyCashSummary([]);
        setSelectedAccountId(nextId);
      }
    } else if (value.trim().length > 0) {
      // Clear previous account ledger immediately when no account matches
      setLedger(null);
      setDailyCashSummary([]);
      setSelectedAccountId('');
    }
  };

  const displayedEntries = useMemo<Array<LedgerEntryRow & { elapsed_days: number | null }>>(() => {
    const baseEntries = ledger?.entries || [];
    const withDays = baseEntries.map((row) => ({
      ...row,
      elapsed_days: computeElapsedDays(row.entry_date, asOfDateIso),
    }));

    if (!isPartyLedger) {
      return withDays;
    }

    const minNum = daysMinFilter.trim() !== '' ? parseInt(daysMinFilter, 10) : null;
    const maxNum = daysMaxFilter.trim() !== '' ? parseInt(daysMaxFilter, 10) : null;

    const filtered = withDays.filter((row) => {
      if (daysFilterPreset === 'all') return true;
      const d = row.elapsed_days;
      if (d === null) return false;
      if (daysFilterPreset === '0') return d === 0;
      if (daysFilterPreset === '0-7') return d >= 0 && d <= 7;
      if (daysFilterPreset === '8-30') return d >= 8 && d <= 30;
      if (daysFilterPreset === '31-60') return d >= 31 && d <= 60;
      if (daysFilterPreset === '61-90') return d >= 61 && d <= 90;
      if (daysFilterPreset === '90+') return d > 90;
      if (daysFilterPreset === 'custom') {
        if (minNum !== null && Number.isFinite(minNum) && d < minNum) return false;
        if (maxNum !== null && Number.isFinite(maxNum) && d > maxNum) return false;
        return true;
      }
      return true;
    });

    if (daysSort === 'chronological') {
      return filtered;
    }

    return [...filtered].sort((a, b) => {
      const da = a.elapsed_days ?? -1;
      const db = b.elapsed_days ?? -1;
      return daysSort === 'asc' ? da - db : db - da;
    });
  }, [ledger?.entries, asOfDateIso, isPartyLedger, daysFilterPreset, daysMinFilter, daysMaxFilter, daysSort]);

  const handleCycleDaysSort = () => {
    setDaysSort((prev) =>
      prev === 'chronological' ? 'desc' : prev === 'desc' ? 'asc' : 'chronological'
    );
  };

  const handleExportCSV = () => {
    if (!ledger) return;
    const headers = isPartyLedger
      ? [
          'Date',
          'Invoice / Voucher No',
          'Type',
          'Description / Narration',
          'Days',
          'Debit (PKR)',
          'Credit (PKR)',
          'Running Balance (PKR)',
          'Dr/Cr',
        ]
      : [
          'Date',
          'Invoice / Voucher No',
          'Type',
          'Description / Narration',
          'Debit (PKR)',
          'Credit (PKR)',
          'Running Balance (PKR)',
          'Dr/Cr',
        ];
    const openingRow = isPartyLedger
      ? [
          `"${startDate ? formatAppDate(startDate) : 'OPENING'}"`,
          '"OPEN-BAL"',
          '"OPENING"',
          '"Opening Balance Brought Forward (B/F)"',
          '""',
          ledger.openingBalanceType === 'Debit' ? ledger.openingBalance.toFixed(2) : '0.00',
          ledger.openingBalanceType === 'Credit' ? ledger.openingBalance.toFixed(2) : '0.00',
          ledger.openingBalance.toFixed(2),
          ledger.openingBalanceType === 'Debit' ? 'Dr' : 'Cr',
        ]
      : [
          `"${startDate ? formatAppDate(startDate) : 'OPENING'}"`,
          '"OPEN-BAL"',
          '"OPENING"',
          '"Opening Balance Brought Forward (B/F)"',
          ledger.openingBalanceType === 'Debit' ? ledger.openingBalance.toFixed(2) : '0.00',
          ledger.openingBalanceType === 'Credit' ? ledger.openingBalance.toFixed(2) : '0.00',
          ledger.openingBalance.toFixed(2),
          ledger.openingBalanceType === 'Debit' ? 'Dr' : 'Cr',
        ];
    const rows = [
      headers.join(','),
      openingRow.join(','),
      ...displayedEntries.map((e) => {
        const cols = [
          `"${formatAppDate(e.entry_date)}"`,
          `"${e.document_number}"`,
          `"${e.reference_type}"`,
          `"${String(e.description || '').replace(/"/g, '""')}"`,
        ];
        if (isPartyLedger) {
          cols.push(e.elapsed_days !== null ? String(e.elapsed_days) : '""');
        }
        cols.push(
          Number(e.debit_amount || 0).toFixed(2),
          Number(e.credit_amount || 0).toFixed(2),
          Number(e.running_balance || 0).toFixed(2),
          e.running_balance_type === 'Debit' ? 'Dr' : 'Cr'
        );
        return cols.join(',');
      }),
    ];

    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Abrar_Medical_${activeTab.toUpperCase()}_Ledger_${
      ledger.account.account_code
    }_${getPakistanDateISO()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const applyScanSelections = (res: LedgerDuplicateScanResult) => {
    const safeIds: number[] = [];
    for (const grp of res.groups) {
      for (const dup of grp.duplicateEntries) {
        if (dup.safeToRemoveJe && dup.journalEntryId > 0) {
          safeIds.push(dup.journalEntryId);
        }
      }
    }
    setDupSelectedJeIds(Array.from(new Set(safeIds)));
    setDupConfirmResolve(false);
  };

  const runLocalDuplicateScan = async (overrideQuery?: string) => {
    setDupScanning(true);
    setDupError(null);
    setDupSuccessMsg(null);
    try {
      const qVal = overrideQuery !== undefined ? overrideQuery : dupSearchQuery;
      const res: LedgerDuplicateScanResult = await api.findDuplicateLedgerEntries({
        q: qVal.trim() || undefined,
        accountId: dupScope === 'selected' && selectedAccountId ? selectedAccountId : undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
      });
      setDupScanResult(res);
      applyScanSelections(res);
    } catch (err: unknown) {
      setDupError(err instanceof Error ? err.message : 'Failed to scan ledgers for duplicates.');
    } finally {
      setDupScanning(false);
    }
  };

  const runCloudDuplicateScan = async () => {
    if (!firebaseUser) {
      setDupError('Sign in with your Google Account in Firebase Cloud Sync first to scan cloud snapshots.');
      return;
    }
    setDupScanning(true);
    setDupError(null);
    setDupSuccessMsg(null);
    try {
      const cloudData = await fetchCloudSyncBatchesForInspection();
      if (!cloudData || cloudData.batches.length === 0) {
        setDupError('No Firebase Cloud sync batches found for this store yet.');
        setDupScanning(false);
        return;
      }
      const res: LedgerDuplicateScanResult = await api.scanCloudBatchesForDuplicateLedgerEntries({
        batches: cloudData.batches,
        q: dupSearchQuery.trim() || undefined,
        accountId: dupScope === 'selected' && selectedAccountId ? selectedAccountId : undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
      });
      setDupScanResult(res);
      setDupSelectedJeIds([]);
      setDupConfirmResolve(false);
    } catch (err: unknown) {
      setDupError(
        err instanceof Error ? err.message : 'Failed to scan Firebase Cloud batches for duplicates.'
      );
    } finally {
      setDupScanning(false);
    }
  };

  const handleOpenDuplicatesModal = () => {
    const initialQ = txSearch.trim();
    setDupSearchQuery(initialQ);
    setDupScope('all');
    setDupError(null);
    setDupSuccessMsg(null);
    setDupConfirmResolve(false);
    setDupModalOpen(true);
    runLocalDuplicateScan(initialQ);
  };

  const handleToggleDupJeId = (jeId: number) => {
    setDupSelectedJeIds((prev) =>
      prev.includes(jeId) ? prev.filter((id) => id !== jeId) : [...prev, jeId]
    );
  };

  const handleResolveSelectedDuplicates = async () => {
    if (!canManageDuplicates || dupSelectedJeIds.length === 0) return;
    setDupResolving(true);
    setDupError(null);
    setDupSuccessMsg(null);
    try {
      const res = await api.resolveDuplicateLedgerEntries({
        duplicateJournalEntryIds: dupSelectedJeIds,
        runAutoReconcile: true,
      });
      setDupSuccessMsg(
        res.message ||
          `Removed ${res.removedJournalEntriesCount || 0} duplicate entries and recalculated ${res.recalculatedAccountIds?.length || 0} account(s).`
      );
      setDupConfirmResolve(false);
      await runLocalDuplicateScan();
      await loadLedgerData();
    } catch (err: unknown) {
      setDupError(err instanceof Error ? err.message : 'Failed to resolve duplicate ledger entries.');
    } finally {
      setDupResolving(false);
    }
  };

  const handleExportDuplicatesCSV = () => {
    if (!dupScanResult || dupScanResult.groups.length === 0) return;
    const headers = [
      'Source',
      'Document / Invoice No',
      'Account Code',
      'Account Name',
      'Side',
      'Reason',
      'Keep Entry No',
      'Keep Date',
      'Duplicate Entry No',
      'Duplicate Date',
      'Duplicate Debit (PKR)',
      'Duplicate Credit (PKR)',
      'Safe Auto-Clean',
    ];
    const rows: string[] = [headers.join(',')];
    for (const grp of dupScanResult.groups) {
      for (const dup of grp.duplicateEntries) {
        rows.push(
          [
            `"${dupScanResult.source}"`,
            `"${grp.documentNumber}"`,
            `"${grp.accountCode}"`,
            `"${String(grp.accountName || '').replace(/"/g, '""')}"`,
            `"${grp.side}"`,
            `"${String(grp.reason || '').replace(/"/g, '""')}"`,
            `"${grp.keepEntry.entryNumber}"`,
            `"${grp.keepEntry.entryDate}"`,
            `"${dup.entryNumber}"`,
            `"${dup.entryDate}"`,
            Number(dup.debitAmount || 0).toFixed(2),
            Number(dup.creditAmount || 0).toFixed(2),
            dup.safeToRemoveJe ? '"Yes"' : '"Verify"',
          ].join(',')
        );
      }
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Abrar_Medical_Ledger_Duplicates_${getPakistanDateISO()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      {/* Top Navigation & Ledger Mode Selector */}
      <div className="bg-white border border-slate-200 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2 shadow-xs print:hidden">
        <div className="flex flex-wrap items-center gap-1.5">
          {onBackToCashbook && (
            <button
              type="button"
              onClick={onBackToCashbook}
              className="px-3 py-1.5 text-xs font-extrabold rounded bg-indigo-600 hover:bg-indigo-700 text-white flex items-center gap-1.5 cursor-pointer shadow-xs transition-colors mr-1"
              title="Return to Cashbook without losing previous filters, date range, or selection"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Cashbook
            </button>
          )}
          <button
            type="button"
            onClick={() => handleTabSwitch('customer')}
            className={`px-3 py-1.5 text-xs font-bold rounded flex items-center gap-1.5 transition-colors ${
              activeTab === 'customer'
                ? 'bg-emerald-800 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Customer Ledger
          </button>

          <button
            type="button"
            onClick={() => handleTabSwitch('supplier')}
            className={`px-3 py-1.5 text-xs font-bold rounded flex items-center gap-1.5 transition-colors ${
              activeTab === 'supplier'
                ? 'bg-emerald-800 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Truck className="w-3.5 h-3.5" />
            Supplier Ledger
          </button>

          <button
            type="button"
            onClick={() => handleTabSwitch('general')}
            className={`px-3 py-1.5 text-xs font-bold rounded flex items-center gap-1.5 transition-colors ${
              activeTab === 'general'
                ? 'bg-emerald-800 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            General Ledger (GL)
          </button>

          <button
            type="button"
            onClick={() => handleTabSwitch('cash-book')}
            className={`px-3 py-1.5 text-xs font-bold rounded flex items-center gap-1.5 transition-colors ${
              activeTab === 'cash-book'
                ? 'bg-emerald-800 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Wallet className="w-3.5 h-3.5" />
            Cash Book
          </button>

          <button
            type="button"
            onClick={() => handleTabSwitch('bank-book')}
            className={`px-3 py-1.5 text-xs font-bold rounded flex items-center gap-1.5 transition-colors ${
              activeTab === 'bank-book'
                ? 'bg-emerald-800 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <Landmark className="w-3.5 h-3.5" />
            Bank Book
          </button>
        </div>

        <div className="flex items-center gap-2">
          {ledger?.account && (
            <WhatsAppSendButton
              label="Send to WhatsApp"
              printElementRef={printableAreaRef}
              paperSize="a4"
              orientation="portrait"
              allowWithoutPhone={activeTab !== 'customer' && activeTab !== 'supplier'}
              skipDuplicateCheck
              payload={{
                documentType: 'ledger',
                documentNumber: `${activeTab.toUpperCase()}-LEDGER-${ledger.account.account_code || ledger.account.id}`,
                documentDate: endDate || getPakistanDateISO(),
                customerAccountId: Number(ledger.account.id),
                customerName: String(ledger.account.account_name || 'Account'),
                customerPhone: String(ledger.account.phone || ''),
                totalAmount: Number(ledger.totalDebit || 0),
                paidAmount: Number(ledger.totalCredit || 0),
                remainingBalance: Number(ledger.closingBalance || 0),
                balanceType: String(ledger.closingBalanceType || 'Debit'),
              }}
              onPhoneSaved={(newPhone) => {
                setLedger((prev) =>
                  prev ? { ...prev, account: { ...prev.account, phone: newPhone } } : prev
                );
              }}
            />
          )}
          <button
            type="button"
            onClick={handleOpenDuplicatesModal}
            className="px-2.5 py-1.5 text-xs font-bold text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded flex items-center gap-1.5 cursor-pointer"
            title="Scan Ledgers for duplicate entries like SI-001-30-NOV-2026"
          >
            <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
            Find Duplicates
          </button>
          <button
            type="button"
            onClick={handleExportCSV}
            className="px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Export Excel/CSV
          </button>
          <button
            type="button"
            onClick={() => {
              if (printableAreaRef.current) {
                printReportDocument(
                  printableAreaRef.current,
                  `Abrar Medical Store - ${activeTab.toUpperCase()} Ledger - ${ledger?.account.account_name || 'Statement'}`
                );
              } else {
                window.print();
              }
            }}
            className="px-2.5 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded flex items-center gap-1.5 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            Print Statement
          </button>
        </div>
      </div>

      {/* Account Selection & Date Filters Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 grid grid-cols-1 md:grid-cols-6 gap-2.5 text-xs shadow-xs print:hidden">
        <div ref={searchBoxRef} className="relative">
          <label className="block font-semibold text-slate-600 mb-0.5">
            Fast Search Account / Code
          </label>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={accountFilterSearch}
              onFocus={() => setSearchDropdownOpen(true)}
              onChange={(e) => handleAccountSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSearchDropdownOpen(true);
                  const nextIdx = Math.min(
                    Math.max(filteredAccountOptions.length - 1, 0),
                    highlightedAccountIdx + 1
                  );
                  setHighlightedAccountIdx(nextIdx);
                  const opt = filteredAccountOptions[nextIdx];
                  if (opt) handleSelectAccountById(String(opt.id));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSearchDropdownOpen(true);
                  const prevIdx = Math.max(0, highlightedAccountIdx - 1);
                  setHighlightedAccountIdx(prevIdx);
                  const opt = filteredAccountOptions[prevIdx];
                  if (opt) handleSelectAccountById(String(opt.id));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  const opt =
                    filteredAccountOptions[highlightedAccountIdx] || filteredAccountOptions[0];
                  if (opt) {
                    handleSelectAccountById(String(opt.id));
                  }
                  setSearchDropdownOpen(false);
                } else if (e.key === 'Escape') {
                  setSearchDropdownOpen(false);
                }
              }}
              placeholder="Type name or code to load..."
              className="w-full pl-8 pr-7 py-1.5 border border-slate-300 rounded focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600 outline-none"
            />
            {accountFilterSearch && (
              <button
                type="button"
                onClick={() => {
                  handleAccountSearchChange('');
                  setSearchDropdownOpen(false);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                title="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {searchDropdownOpen && accountFilterSearch.trim().length > 0 && (
            <div className="absolute left-0 right-0 top-full mt-1 z-40 bg-white border border-slate-300 rounded-lg shadow-xl max-h-60 overflow-y-auto">
              {filteredAccountOptions.length === 0 ? (
                <div className="px-3 py-2 text-slate-500 text-[11px]">
                  No matching account found.
                </div>
              ) : (
                filteredAccountOptions.slice(0, 40).map((a, idx) => {
                  const isSelected = String(a.id) === String(selectedAccountId);
                  const isHighlighted = idx === highlightedAccountIdx;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectAccountById(String(a.id));
                        setAccountFilterSearch(a.account_name || '');
                        setSearchDropdownOpen(false);
                      }}
                      className={`w-full text-left px-2.5 py-1.5 border-b border-slate-100 last:border-b-0 flex items-center justify-between gap-2 cursor-pointer ${
                        isSelected
                          ? 'bg-emerald-50 text-emerald-900 font-bold'
                          : isHighlighted
                          ? 'bg-slate-100 text-slate-900'
                          : 'hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <span className="truncate">
                        <span className="font-mono text-[10px] text-slate-500 mr-1">
                          [{a.account_code}]
                        </span>
                        {a.account_name}
                      </span>
                      <span className="font-mono text-[10px] text-slate-600 shrink-0">
                        Rs. {Number(a.current_balance || 0).toLocaleString('en-PK', { minimumFractionDigits: 0 })}{' '}
                        {a.current_balance_type === 'Debit' ? 'Dr' : 'Cr'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        <div className="md:col-span-2">
          <label className="block font-semibold text-slate-600 mb-0.5">
            Select {activeTab === 'customer' ? 'Customer' : activeTab === 'supplier' ? 'Supplier' : 'Account'} ({filteredAccountOptions.length})
          </label>
          <select
            value={selectedAccountId}
            onChange={(e) => handleSelectAccountById(e.target.value)}
            className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-semibold text-slate-900 bg-white"
          >
            {filteredAccountOptions.length === 0 ? (
              <option value="">No matching accounts</option>
            ) : (
              filteredAccountOptions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.account_code} — {a.account_name} (Bal: Rs.{' '}
                  {Number(a.current_balance || 0).toLocaleString('en-PK', {
                    minimumFractionDigits: 2,
                  })}{' '}
                  {a.current_balance_type === 'Debit' ? 'Dr' : 'Cr'})
                </option>
              ))
            )}
          </select>
        </div>

        <div>
          <label className="block font-semibold text-slate-600 mb-0.5">From Date</label>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
          />
        </div>

        <div>
          <label className="block font-semibold text-slate-600 mb-0.5">To Date</label>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
          />
        </div>

        <div>
          <label className="block font-semibold text-slate-600 mb-0.5">
            Search Invoice / Narration
          </label>
          <div className="flex items-center gap-1">
            <input
              type="text"
              value={txSearch}
              onChange={(e) => setTxSearch(e.target.value)}
              placeholder="Invoice / Voucher..."
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
            />
            <button
              type="button"
              onClick={loadLedgerData}
              className="p-1.5 bg-slate-100 hover:bg-slate-200 rounded border border-slate-300"
              title="Refresh Ledger"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Days Sorting & Filtering Controls (Customer / Supplier Ledger) */}
      {isPartyLedger && (
        <div className="bg-white border border-slate-200 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shadow-xs print:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-slate-700">Days Filter:</span>
            <select
              value={daysFilterPreset}
              onChange={(e) => setDaysFilterPreset(e.target.value as DaysFilterPreset)}
              className="px-2.5 py-1 border border-slate-300 rounded font-semibold bg-white text-slate-800"
            >
              <option value="all">All Days</option>
              <option value="0">Today (0 Days)</option>
              <option value="0-7">0 – 7 Days</option>
              <option value="8-30">8 – 30 Days</option>
              <option value="31-60">31 – 60 Days</option>
              <option value="61-90">61 – 90 Days</option>
              <option value="90+">Over 90 Days (90+)</option>
              <option value="custom">Custom Days Range</option>
            </select>

            {daysFilterPreset === 'custom' && (
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={daysMinFilter}
                  onChange={(e) => setDaysMinFilter(e.target.value.replace(/[^\d]/g, ''))}
                  placeholder="Min"
                  className="w-20 px-2 py-1 border border-slate-300 rounded font-mono text-slate-800"
                />
                <span className="text-slate-400">to</span>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={daysMaxFilter}
                  onChange={(e) => setDaysMaxFilter(e.target.value.replace(/[^\d]/g, ''))}
                  placeholder="Max"
                  className="w-20 px-2 py-1 border border-slate-300 rounded font-mono text-slate-800"
                />
              </div>
            )}

            <span className="font-bold text-slate-700 ml-1">Sort:</span>
            <select
              value={daysSort}
              onChange={(e) => setDaysSort(e.target.value as DaysSortOrder)}
              className="px-2.5 py-1 border border-slate-300 rounded font-semibold bg-white text-slate-800"
            >
              <option value="chronological">Chronological (Ledger Order)</option>
              <option value="desc">Days: High to Low (Oldest First)</option>
              <option value="asc">Days: Low to High (Newest First)</option>
            </select>

            {(daysFilterPreset !== 'all' || daysSort !== 'chronological') && (
              <button
                type="button"
                onClick={() => {
                  setDaysFilterPreset('all');
                  setDaysMinFilter('');
                  setDaysMaxFilter('');
                  setDaysSort('chronological');
                }}
                className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold cursor-pointer"
              >
                Reset Days
              </button>
            )}
          </div>

          <div className="text-[11px] font-mono text-slate-500">
            As of {formatAppDate(asOfDateIso)}
          </div>
        </div>
      )}

      {/* Printable Ledger Area */}
      <ReportZoomWrapper label="Ledger Statement Preview Zoom">
      <div ref={printableAreaRef} className="space-y-3">
        <PrintDocumentHeader
          title={
            activeTab === 'customer'
              ? 'CUSTOMER RECEIVABLE LEDGER STATEMENT'
              : activeTab === 'supplier'
              ? 'SUPPLIER PAYABLE LEDGER STATEMENT'
              : activeTab === 'cash-book'
              ? 'CASH BOOK STATEMENT (DAILY CASH REGISTER)'
              : activeTab === 'bank-book'
              ? 'BANK BOOK STATEMENT (ACCOUNT MOVEMENT)'
              : 'GENERAL ACCOUNT LEDGER STATEMENT'
          }
          subtitle={`Account: ${ledger?.account.account_code || ''} — ${ledger?.account.account_name || 'Selected Account'}`}
          metaItems={[
            { label: 'Account Code', value: ledger?.account.account_code || '-' },
            { label: 'Account Group', value: ledger?.account.account_group || '-' },
            { label: 'Statement Period', value: formatDateRange(startDate, endDate, 'Opening', 'Current') },
            {
              label: 'Closing Balance',
              value: ledger
                ? `Rs. ${ledger.closingBalance.toLocaleString('en-PK', { minimumFractionDigits: 2 })} (${ledger.closingBalanceType === 'Debit' ? 'Dr' : 'Cr'})`
                : '-',
            },
          ]}
        />

        {/* Summary Strip */}
      {ledger && (
        <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
          <div className="bg-white border border-slate-200 rounded-lg p-2.5">
            <div className="text-[10px] font-bold uppercase text-slate-500">Opening Balance</div>
            <div className="text-xs font-extrabold font-mono text-slate-900 mt-0.5">
              Rs. {ledger.openingBalance.toLocaleString('en-PK', { minimumFractionDigits: 2 })}{' '}
              <span className="text-[10px]">{ledger.openingBalanceType === 'Debit' ? 'Dr' : 'Cr'}</span>
            </div>
          </div>

          {activeTab === 'customer' && (
            <>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-emerald-700">Total Sales (+)</div>
                <div className="text-xs font-extrabold font-mono text-emerald-800 mt-0.5">
                  Rs. {ledger.breakdown.salesAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-amber-700">Sales Returns (-)</div>
                <div className="text-xs font-extrabold font-mono text-amber-800 mt-0.5">
                  Rs. {ledger.breakdown.salesReturnsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-sky-700">Customer Receipts (-)</div>
                <div className="text-xs font-extrabold font-mono text-sky-800 mt-0.5">
                  Rs. {ledger.breakdown.customerReceiptsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-slate-600">Adjustments</div>
                <div className="text-xs font-extrabold font-mono text-slate-800 mt-0.5">
                  Rs. {ledger.breakdown.adjustmentsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
            </>
          )}

          {activeTab === 'supplier' && (
            <>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-indigo-700">Total Purchases (+)</div>
                <div className="text-xs font-extrabold font-mono text-indigo-800 mt-0.5">
                  Rs. {ledger.breakdown.purchasesAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-amber-700">Purchase Returns (-)</div>
                <div className="text-xs font-extrabold font-mono text-amber-800 mt-0.5">
                  Rs. {ledger.breakdown.purchaseReturnsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-emerald-700">Supplier Payments (-)</div>
                <div className="text-xs font-extrabold font-mono text-emerald-800 mt-0.5">
                  Rs. {ledger.breakdown.supplierPaymentsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-slate-600">Adjustments</div>
                <div className="text-xs font-extrabold font-mono text-slate-800 mt-0.5">
                  Rs. {ledger.breakdown.adjustmentsAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
            </>
          )}

          {(activeTab === 'general' || activeTab === 'cash-book' || activeTab === 'bank-book') && (
            <>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-emerald-700">
                  {activeTab === 'cash-book'
                    ? 'Total Cash Receipts (Dr)'
                    : activeTab === 'bank-book'
                    ? 'Total Bank Deposits / Receipts (Dr)'
                    : 'Period Total Debit (Dr)'}
                </div>
                <div className="text-xs font-extrabold font-mono text-emerald-800 mt-0.5">
                  Rs. {ledger.totalDebit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-rose-700">
                  {activeTab === 'cash-book'
                    ? 'Total Cash Payments (Cr)'
                    : activeTab === 'bank-book'
                    ? 'Total Bank Withdrawals / Payments (Cr)'
                    : 'Period Total Credit (Cr)'}
                </div>
                <div className="text-xs font-extrabold font-mono text-rose-800 mt-0.5">
                  Rs. {ledger.totalCredit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-slate-600">Transactions</div>
                <div className="text-xs font-extrabold font-mono text-slate-800 mt-0.5">
                  {ledger.entries.length} Entries
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                <div className="text-[10px] font-bold uppercase text-slate-600">Account Group</div>
                <div className="text-xs font-bold text-slate-800 mt-0.5 truncate">
                  {ledger.account.account_group}
                </div>
              </div>
            </>
          )}

          <div className="bg-slate-900 text-white rounded-lg p-2.5">
            <div className="text-[10px] font-bold uppercase text-emerald-300">Closing Balance</div>
            <div className="text-xs font-extrabold font-mono mt-0.5">
              Rs. {ledger.closingBalance.toLocaleString('en-PK', { minimumFractionDigits: 2 })}{' '}
              <span className="text-emerald-300">
                {ledger.closingBalanceType === 'Debit' ? 'Dr' : 'Cr'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Datasheet Ledger Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden shadow-xs">
        {ledger && (
          <div className="px-3 py-2 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-emerald-700" />
              <span className="font-mono font-bold text-slate-900">
                {ledger.account.account_code}
              </span>
              <span className="font-bold text-slate-900">— {ledger.account.account_name}</span>
              {ledger.account.filer_status && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-white border border-slate-300">
                  {ledger.account.filer_status}
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-600 font-mono">
              {isPartyLedger && displayedEntries.length !== ledger.entries.length
                ? `Showing ${displayedEntries.length} of ${ledger.entries.length} entries`
                : `Showing ${ledger.entries.length} chronological entries`}
            </div>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-900 text-white text-[11px] uppercase">
                <th className="px-3 py-2 w-28">Date</th>
                <th className="px-3 py-2 w-40">
                  {activeTab === 'customer'
                    ? 'Invoice / Voucher No'
                    : activeTab === 'supplier'
                    ? 'Purchase Bill / Voucher'
                    : 'Voucher / Entry No'}
                </th>
                <th className="px-3 py-2 w-28">Ref Type</th>
                <th className="px-3 py-2">Description / Narration</th>
                {isPartyLedger && (
                  <th className="px-3 py-2 w-20 text-center">
                    <button
                      type="button"
                      onClick={handleCycleDaysSort}
                      className="inline-flex items-center justify-center gap-1 uppercase font-bold text-white hover:text-emerald-300 cursor-pointer"
                      title="Sort by Days elapsed (click to toggle)"
                    >
                      <span>Days</span>
                      {daysSort === 'asc' ? (
                        <ArrowUp className="w-3 h-3 text-emerald-300" />
                      ) : daysSort === 'desc' ? (
                        <ArrowDown className="w-3 h-3 text-emerald-300" />
                      ) : (
                        <ArrowUpDown className="w-3 h-3 text-slate-400" />
                      )}
                    </button>
                  </th>
                )}
                <th className="px-3 py-2 w-36 text-right">Debit (PKR)</th>
                <th className="px-3 py-2 w-36 text-right">Credit (PKR)</th>
                <th className="px-3 py-2 w-44 text-right">Running Balance</th>
              </tr>
            </thead>
            <tbody>
              {!ledger ? (
                <tr>
                  <td colSpan={isPartyLedger ? 8 : 7} className="px-4 py-8 text-center text-slate-500">
                    {loading
                      ? 'Loading Ledger Statement...'
                      : hasSearchNoMatch
                      ? `No matching account found for "${accountFilterSearch.trim()}".`
                      : 'Select an account to view its ledger.'}
                  </td>
                </tr>
              ) : (
                <>
                  {/* Opening Balance Row */}
                  <tr className="bg-amber-50/60 border-b border-slate-200 font-semibold">
                    <td className="px-3 py-2 font-mono text-slate-700">
                      {startDate ? formatAppDate(startDate) : 'OPENING'}
                    </td>
                    <td className="px-3 py-2 font-mono text-slate-700">OPEN-BAL</td>
                    <td className="px-3 py-2">
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-100 text-amber-800 font-mono">
                        B/F
                      </span>
                    </td>
                    <td className="px-3 py-2 text-slate-800">
                      Opening Balance Brought Forward
                    </td>
                    {isPartyLedger && (
                      <td className="px-3 py-2 text-center font-mono text-slate-400">—</td>
                    )}
                    <td className="px-3 py-2 text-right font-mono text-emerald-700">
                      {ledger.openingBalanceType === 'Debit'
                        ? ledger.openingBalance.toLocaleString('en-PK', {
                            minimumFractionDigits: 2,
                          })
                        : '0.00'}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-rose-700">
                      {ledger.openingBalanceType === 'Credit'
                        ? ledger.openingBalance.toLocaleString('en-PK', {
                            minimumFractionDigits: 2,
                          })
                        : '0.00'}
                    </td>
                    <td className="px-3 py-2 text-right font-mono font-bold text-slate-900">
                      Rs.{' '}
                      {ledger.openingBalance.toLocaleString('en-PK', {
                        minimumFractionDigits: 2,
                      })}{' '}
                      {ledger.openingBalanceType === 'Debit' ? 'Dr' : 'Cr'}
                    </td>
                  </tr>

                  {displayedEntries.length === 0 ? (
                    <tr>
                      <td
                        colSpan={isPartyLedger ? 8 : 7}
                        className="px-4 py-6 text-center text-slate-500"
                      >
                        No ledger transactions match the selected filters.
                      </td>
                    </tr>
                  ) : (
                    displayedEntries.map((row) => (
                      <tr
                        key={row.id}
                        className="border-b border-slate-200/80 hover:bg-slate-50 transition-colors"
                      >
                        <td className="px-3 py-1.5 font-mono text-slate-700 whitespace-nowrap">
                          {formatAppDate(row.entry_date)}
                        </td>
                        <td className="px-3 py-1.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                          {row.document_number}
                        </td>
                        <td className="px-3 py-1.5">
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 font-mono">
                            {row.reference_type}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 text-slate-800">{row.description}</td>
                        {isPartyLedger && (
                          <td className="px-3 py-1.5 text-center font-mono font-bold tabular-nums text-slate-800 whitespace-nowrap">
                            {row.elapsed_days !== null ? row.elapsed_days : '—'}
                          </td>
                        )}
                        <td className="px-3 py-1.5 text-right font-mono font-medium text-emerald-700">
                          {row.debit_amount > 0
                            ? row.debit_amount.toLocaleString('en-PK', {
                                minimumFractionDigits: 2,
                              })
                            : '—'}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono font-medium text-rose-700">
                          {row.credit_amount > 0
                            ? row.credit_amount.toLocaleString('en-PK', {
                                minimumFractionDigits: 2,
                              })
                            : '—'}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono font-bold text-slate-900">
                          Rs.{' '}
                          {row.running_balance.toLocaleString('en-PK', {
                            minimumFractionDigits: 2,
                          })}{' '}
                          <span
                            className={
                              row.running_balance_type === 'Debit'
                                ? 'text-emerald-700'
                                : 'text-indigo-700'
                            }
                          >
                            {row.running_balance_type === 'Debit' ? 'Dr' : 'Cr'}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </>
              )}
            </tbody>
            {ledger && (
              <tfoot>
                <tr className="bg-slate-900 text-white font-bold text-xs">
                  <td colSpan={isPartyLedger ? 5 : 4} className="px-3 py-2 text-right uppercase">
                    Closing Balance Carried Forward (C/F):
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-emerald-300">
                    Rs. {ledger.totalDebit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-rose-300">
                    Rs. {ledger.totalCredit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-amber-300">
                    Rs.{' '}
                    {ledger.closingBalance.toLocaleString('en-PK', {
                      minimumFractionDigits: 2,
                    })}{' '}
                    {ledger.closingBalanceType === 'Debit' ? 'Dr' : 'Cr'}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* Daily Cash Balance Table (Cash Book Exclusive) */}
      {activeTab === 'cash-book' && dailyCashSummary.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden shadow-xs">
          <div className="px-3 py-2 bg-slate-900 text-white text-xs font-bold flex items-center justify-between">
            <span>Daily Cash Balance Summary (Day-by-Day Cash Drawer Reconciliation)</span>
            <span className="font-mono text-[11px] text-emerald-300">
              {dailyCashSummary.length} Active Cash Days
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-100 border-b border-slate-300 text-[11px] font-bold uppercase text-slate-700">
                  <th className="px-3 py-1.5">Date</th>
                  <th className="px-3 py-1.5 text-center">Transactions</th>
                  <th className="px-3 py-1.5 text-right">Opening Cash</th>
                  <th className="px-3 py-1.5 text-right">Cash Receipts (+)</th>
                  <th className="px-3 py-1.5 text-right">Cash Payments (-)</th>
                  <th className="px-3 py-1.5 text-right">Daily Closing Cash</th>
                </tr>
              </thead>
              <tbody>
                {dailyCashSummary.map((d) => (
                  <tr key={d.date} className="border-b border-slate-200 hover:bg-slate-50">
                    <td className="px-3 py-1.5 font-mono font-bold text-slate-900">
                      {formatAppDate(d.date)}
                    </td>
                    <td className="px-3 py-1.5 text-center font-mono">{d.txCount}</td>
                    <td className="px-3 py-1.5 text-right font-mono">
                      Rs. {Number(d.openingCash).toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-emerald-700 font-semibold">
                      Rs. {Number(d.cashReceipts).toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-rose-700 font-semibold">
                      Rs. {Number(d.cashPayments).toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono font-bold text-slate-900">
                      Rs. {Number(d.closingCash).toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </div>
      </ReportZoomWrapper>

      {/* Find Duplicate Ledger Entries Modal */}
      {dupModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 print:hidden">
          <div className="bg-white border border-slate-200 rounded-xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <div>
                  <h3 className="text-sm font-bold">
                    Ledger Duplicate Entry Scanner (Invoices, Bills &amp; Vouchers)
                  </h3>
                  <p className="text-[11px] text-slate-300">
                    Detects duplicate postings like SI-001-30-NOV-2026 on the same account side while preserving valid invoice + payment receipt pairs.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDupModalOpen(false)}
                className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Search & Scan Controls */}
            <div className="p-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-end gap-2 text-xs">
              <div className="flex-1 min-w-[230px]">
                <label className="block font-semibold text-slate-700 mb-1">
                  Search Invoice / Voucher No or Account (Optional)
                </label>
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={dupSearchQuery}
                    onChange={(e) => setDupSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') runLocalDuplicateScan();
                    }}
                    placeholder="e.g. SI-001-30-NOV-2026 (blank = scan ALL ledgers)"
                    className="w-full pl-8 pr-7 py-1.5 border border-slate-300 rounded bg-white font-mono text-xs focus:border-emerald-600 focus:ring-1 focus:ring-emerald-600 outline-none"
                  />
                  {dupSearchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setDupSearchQuery('');
                        runLocalDuplicateScan('');
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="w-52">
                <label className="block font-semibold text-slate-700 mb-1">Scan Scope</label>
                <select
                  value={dupScope}
                  onChange={(e) => setDupScope(e.target.value as 'all' | 'selected')}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white font-semibold"
                >
                  <option value="all">All Accounts Across Store</option>
                  <option value="selected" disabled={!selectedAccountId}>
                    Current Selected Account Only
                  </option>
                </select>
              </div>

              <button
                type="button"
                disabled={dupScanning}
                onClick={() => runLocalDuplicateScan()}
                className="px-3 py-1.5 rounded bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${dupScanning ? 'animate-spin' : ''}`} />
                Scan Local DB
              </button>

              <button
                type="button"
                disabled={dupScanning}
                onClick={runCloudDuplicateScan}
                className="px-3 py-1.5 rounded bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white font-bold flex items-center gap-1.5 cursor-pointer"
                title={
                  firebaseUser
                    ? 'Inspect Firebase Cloud Sync batches for duplicate ledger entries'
                    : 'Sign in with Google on Firebase Cloud panel first'
                }
              >
                <Cloud className="w-3.5 h-3.5" />
                Scan Firebase Cloud
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-3 space-y-3">
              {dupError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
                  {dupError}
                </div>
              )}
              {dupSuccessMsg && (
                <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
                  <span>{dupSuccessMsg}</span>
                </div>
              )}

              {dupScanResult && (
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs">
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Source</div>
                    <div className="font-bold text-slate-900 mt-0.5">
                      {dupScanResult.source === 'firebase_cloud' ? 'Firebase Cloud' : 'Local SQLite'}
                    </div>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Scanned Lines</div>
                    <div className="font-mono font-bold text-slate-900 mt-0.5">
                      {dupScanResult.scannedLinesCount} ({dupScanResult.scannedAccountsCount} Accts)
                    </div>
                  </div>
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-amber-700">Duplicate Groups</div>
                    <div className="font-mono font-extrabold text-amber-900 mt-0.5">
                      {dupScanResult.totalGroupsFound}
                    </div>
                  </div>
                  <div className="bg-rose-50 border border-rose-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-rose-700">Extra Entries</div>
                    <div className="font-mono font-extrabold text-rose-900 mt-0.5">
                      {dupScanResult.totalDuplicateRowsFound}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Excess Debit</div>
                    <div className="font-mono font-bold text-emerald-700 mt-0.5">
                      Rs. {dupScanResult.totalExcessDebit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-2">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Excess Credit</div>
                    <div className="font-mono font-bold text-rose-700 mt-0.5">
                      Rs. {dupScanResult.totalExcessCredit.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                    </div>
                  </div>
                </div>
              )}

              {dupScanning ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  Scanning journal entries, invoice links, and ledger postings...
                </div>
              ) : dupScanResult && dupScanResult.groups.length === 0 ? (
                <div className="py-10 px-4 text-center bg-emerald-50/70 border border-emerald-200 rounded-lg">
                  <CheckCircle2 className="w-8 h-8 text-emerald-700 mx-auto mb-2" />
                  <div className="text-sm font-bold text-emerald-900">
                    No Duplicate Ledger Entries Found
                  </div>
                  <p className="text-xs text-emerald-800 mt-1">
                    {dupSearchQuery.trim()
                      ? `No duplicate entries matched "${dupSearchQuery.trim()}" across ${dupScanResult.scannedLinesCount} posted ledger entries.`
                      : `All ${dupScanResult.scannedLinesCount} posted ledger entries across ${dupScanResult.scannedAccountsCount} account(s) have no duplicate invoice/voucher postings.`}
                  </p>
                </div>
              ) : (
                dupScanResult?.groups.map((grp) => (
                  <div
                    key={grp.groupKey}
                    className="border border-slate-300 rounded-lg overflow-hidden bg-white shadow-xs"
                  >
                    <div className="px-3 py-2 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono font-bold">
                          {grp.documentNumber}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded font-bold text-[10px] uppercase ${
                            grp.severity === 'exact'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {grp.side} • {grp.duplicateCount}x Posted
                        </span>
                        <span className="font-bold text-slate-900">
                          {grp.accountCode} — {grp.accountName}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-rose-700">
                          Excess: Rs. {grp.excessAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })}
                        </span>
                        {grp.accountId > 0 && dupScanResult.source === 'local_sqlite' && (
                          <button
                            type="button"
                            onClick={() => {
                              const targetTab: LedgerWorkspaceTab =
                                grp.accountGroup === 'Supplier'
                                  ? 'supplier'
                                  : grp.accountGroup === 'Cash in Hand'
                                  ? 'cash-book'
                                  : grp.accountGroup === 'Bank'
                                  ? 'bank-book'
                                  : grp.accountGroup === 'Customer'
                                  ? 'customer'
                                  : 'general';
                              setActiveTab(targetTab);
                              setSelectedAccountId(String(grp.accountId));
                              setTxSearch(grp.documentNumber);
                              setDupModalOpen(false);
                            }}
                            className="px-2 py-1 rounded bg-white hover:bg-slate-50 border border-slate-300 text-[11px] font-bold text-slate-800 cursor-pointer"
                          >
                            Open Ledger
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="px-3 py-1.5 bg-amber-50/50 border-b border-slate-200 text-[11px] text-slate-700">
                      {grp.reason}
                    </div>

                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 text-[10px] uppercase text-slate-600 border-b border-slate-200">
                          <th className="px-2.5 py-1.5 w-10 text-center">Pick</th>
                          <th className="px-2.5 py-1.5 w-28">Status</th>
                          <th className="px-2.5 py-1.5 w-24">Date</th>
                          <th className="px-2.5 py-1.5 w-36">JE / Entry No</th>
                          <th className="px-2.5 py-1.5">Description</th>
                          <th className="px-2.5 py-1.5 w-28 text-right">Debit</th>
                          <th className="px-2.5 py-1.5 w-28 text-right">Credit</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr className="bg-emerald-50/40 border-b border-slate-200">
                          <td className="px-2.5 py-1.5 text-center text-emerald-700 font-bold">—</td>
                          <td className="px-2.5 py-1.5">
                            <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                              KEEP ORIGINAL
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5 font-mono text-slate-700">
                            {formatAppDate(grp.keepEntry.entryDate)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono font-semibold text-slate-900">
                            {grp.keepEntry.entryNumber}
                          </td>
                          <td className="px-2.5 py-1.5 text-slate-700">{grp.keepEntry.description}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono text-emerald-700">
                            {grp.keepEntry.debitAmount > 0
                              ? grp.keepEntry.debitAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })
                              : '—'}
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-mono text-rose-700">
                            {grp.keepEntry.creditAmount > 0
                              ? grp.keepEntry.creditAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })
                              : '—'}
                          </td>
                        </tr>

                        {grp.duplicateEntries.map((dup) => {
                          const canCheck =
                            dupScanResult.source === 'local_sqlite' &&
                            !dup.sameJournalEntryAsKeep &&
                            dup.journalEntryId > 0 &&
                            grp.matchType !== 'DUPLICATE_DOCUMENT_HEADER';
                          const checked = dupSelectedJeIds.includes(dup.journalEntryId);
                          return (
                            <tr
                              key={`${grp.groupKey}_${dup.journalEntryId}_${dup.journalLineId}`}
                              className="bg-rose-50/40 border-b border-slate-200 last:border-b-0"
                            >
                              <td className="px-2.5 py-1.5 text-center">
                                {canCheck ? (
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => handleToggleDupJeId(dup.journalEntryId)}
                                    className="rounded border-slate-400 cursor-pointer"
                                  />
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                              <td className="px-2.5 py-1.5">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                    dup.safeToRemoveJe
                                      ? 'bg-rose-100 text-rose-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {dup.safeToRemoveJe
                                    ? 'DUPLICATE (SAFE)'
                                    : dup.sameJournalEntryAsKeep
                                    ? 'SAME JE LINE'
                                    : 'VERIFY LINKED'}
                                </span>
                              </td>
                              <td className="px-2.5 py-1.5 font-mono text-slate-700">
                                {formatAppDate(dup.entryDate)}
                              </td>
                              <td className="px-2.5 py-1.5 font-mono font-semibold text-rose-900">
                                {dup.entryNumber}
                              </td>
                              <td className="px-2.5 py-1.5 text-slate-700">{dup.description}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono font-semibold text-emerald-700">
                                {dup.debitAmount > 0
                                  ? dup.debitAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })
                                  : '—'}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono font-semibold text-rose-700">
                                {dup.creditAmount > 0
                                  ? dup.creditAmount.toLocaleString('en-PK', { minimumFractionDigits: 2 })
                                  : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ))
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-4 py-2.5 bg-slate-100 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                {dupScanResult && dupScanResult.groups.length > 0 && (
                  <button
                    type="button"
                    onClick={handleExportDuplicatesCSV}
                    className="px-2.5 py-1.5 rounded bg-white hover:bg-slate-50 border border-slate-300 font-semibold text-slate-800 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export Duplicate Report (CSV)
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {canManageDuplicates &&
                  dupScanResult?.source === 'local_sqlite' &&
                  dupSelectedJeIds.length > 0 &&
                  (dupConfirmResolve ? (
                    <div className="flex items-center gap-2 bg-rose-50 border border-rose-300 rounded px-2.5 py-1">
                      <span className="font-bold text-rose-900">
                        Remove {dupSelectedJeIds.length} duplicate entry/entries? (Auto backup runs first)
                      </span>
                      <button
                        type="button"
                        disabled={dupResolving}
                        onClick={handleResolveSelectedDuplicates}
                        className="px-2.5 py-1 rounded bg-rose-700 hover:bg-rose-800 text-white font-bold cursor-pointer"
                      >
                        {dupResolving ? 'Removing...' : 'Confirm Remove'}
                      </button>
                      <button
                        type="button"
                        disabled={dupResolving}
                        onClick={() => setDupConfirmResolve(false)}
                        className="px-2 py-1 rounded bg-white border border-slate-300 text-slate-700 font-semibold cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setDupConfirmResolve(true)}
                      className="px-3 py-1.5 rounded bg-rose-700 hover:bg-rose-800 text-white font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Remove Selected Duplicates ({dupSelectedJeIds.length})
                    </button>
                  ))}

                <button
                  type="button"
                  onClick={() => setDupModalOpen(false)}
                  className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-900 text-white font-semibold cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
