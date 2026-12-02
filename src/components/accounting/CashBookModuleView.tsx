import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import * as XLSX from 'xlsx';
import {
  Wallet,
  Building2,
  Save,
  RotateCcw,
  Printer,
  Search,
  Eye,
  Pencil,
  Trash2,
  Download,
  Calendar,
  Share2,
  CheckCircle2,
  AlertCircle,
  X,
  ChevronLeft,
  ChevronRight,
  TrendingUp,
  TrendingDown,
  ArrowRightLeft,
  DollarSign,
  Receipt,
  History,
  ShieldAlert,
  ArrowDownRight,
  ArrowUpRight,
  BookOpen,
  Phone,
} from 'lucide-react';
import { api } from '../../services/api';
import { offlineStorage } from '../../services/offlineStorage';
import { useAuth } from '../../context/AuthContext';
import {
  CashBookTransactionType,
  CashBookCategory,
  CashBookVoucher,
  CashBookSummaryResponse,
  CashBookBreakdownResponse,
  CashBookAccountsResponse,
} from '../../types/cashBook';
import {
  formatPKR,
  formatPKTDate,
  formatAppDate,
  getPakistanDateISO,
  formatAmountInWordsPKR,
} from '../../utils/formatters';
import { executePrintElement } from '../../utils/printEngine';
import { normalizeWhatsAppNumber } from '../../utils/whatsapp';
import {
  buildCashbookVoucherPdfFilename,
  generatePdfFromPrintElement,
  sharePdfFileViaWhatsApp,
  triggerPdfDownload,
} from '../../utils/whatsappPdfShare';

interface CashBookModuleViewProps {
  isActive?: boolean;
  onNavigateToCustomerLedger?: (customerId: number) => void;
  onNavigateToSupplierLedger?: (supplierId: number) => void;
}

interface CashBookAuditLog {
  id: number;
  voucher_id: number | null;
  voucher_number: string;
  action: string;
  details: string;
  previous_values: string | null;
  new_values: string | null;
  performed_by: string;
  performed_by_role: string;
  created_at: string;
}

// Format input amount into readable string or parse back cleanly
function sanitizeAmountInput(val: string): string {
  // Allow digits, single decimal point, and commas
  return val.replace(/[^0-9.,]/g, '');
}

function parseAmountNumber(val: string): number {
  if (!val) return 0;
  const clean = val.replace(/,/g, '').trim();
  const num = parseFloat(clean);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : 0;
}

function resolvePartyLedgerType(
  accountGroup?: string | null,
  txType?: string | null,
  cat?: string | null
): 'customer' | 'supplier' | null {
  const grp = String(accountGroup || '').trim();
  if (grp === 'Customer' || grp === 'Customers') return 'customer';
  if (grp === 'Supplier' || grp === 'Suppliers') return 'supplier';
  if (grp === 'Customer & Supplier') {
    if (txType === 'Payment' || cat === 'supplier_payment') return 'supplier';
    return 'customer';
  }
  return null;
}

export const CashBookModuleView: React.FC<CashBookModuleViewProps> = ({
  isActive = true,
  onNavigateToCustomerLedger,
  onNavigateToSupplierLedger,
}) => {
  const { user, isSuperAdmin } = useAuth();
  const isAdmin = isSuperAdmin || user?.role === 'Super Admin' || user?.role === 'Administrator';

  // Date Range state (defaults to today)
  const todayStr = getPakistanDateISO();
  const [startDate, setStartDate] = useState<string>(todayStr);
  const [endDate, setEndDate] = useState<string>(todayStr);
  const [activeDatePreset, setActiveDatePreset] = useState<'today' | 'yesterday' | 'week' | 'month' | 'custom'>('today');

  // Active Tab
  const [activeTab, setActiveTab] = useState<
    | 'register'
    | 'daily_summary'
    | 'who_paid'
    | 'whom_paid'
    | 'inflows_outflows'
    | 'bank_contra'
    | 'account_balances'
    | 'audit_trail'
  >('register');

  // Reference Accounts data
  const [accountsData, setAccountsData] = useState<CashBookAccountsResponse | null>(null);
  const [summaryData, setSummaryData] = useState<CashBookSummaryResponse | null>(null);
  const [breakdownData, setBreakdownData] = useState<CashBookBreakdownResponse | null>(null);
  const [auditLogs, setAuditLogs] = useState<CashBookAuditLog[]>([]);

  // Vouchers Register list
  const [vouchers, setVouchers] = useState<CashBookVoucher[]>([]);
  const [totalVouchers, setTotalVouchers] = useState<number>(0);
  const [registerPage, setRegisterPage] = useState<number>(1);
  const pageSize = 25;

  // Filter state for register
  const [filterSearch, setFilterSearch] = useState<string>('');
  const [filterType, setFilterType] = useState<string>('all');
  const [filterCategory, setFilterCategory] = useState<string>('all');
  const [filterAccount, setFilterAccount] = useState<string>('all');

  // Entry Form State
  const [editingVoucherId, setEditingVoucherId] = useState<number | null>(null);
  const [voucherNumber, setVoucherNumber] = useState<string>('001');
  const [_sequenceNumber, setSequenceNumber] = useState<number>(1);
  const [voucherDate, setVoucherDate] = useState<string>(todayStr);
  const [transactionType, setTransactionType] = useState<CashBookTransactionType>('Receipt');
  const [category, setCategory] = useState<CashBookCategory>('customer_receipt');

  // Account Search Picker State
  const [headAccountId, setHeadAccountId] = useState<number>(0);
  const [headAccountSearch, setHeadAccountSearch] = useState<string>('');
  const [isHeadSearchOpen, setIsHeadSearchOpen] = useState<boolean>(false);
  const [accountCategoryFilter, setAccountCategoryFilter] = useState<'ALL' | 'Customer' | 'Supplier' | 'Expense' | 'Bank' | 'Other'>('ALL');
  const headSearchRef = useRef<HTMLDivElement | null>(null);

  const [cashBankAccountId, setCashBankAccountId] = useState<number>(0);

  // Amount Inputs: Distinct and Mutually Exclusive
  const [receiptAmountStr, setReceiptAmountStr] = useState<string>('');
  const [paymentAmountStr, setPaymentAmountStr] = useState<string>('');
  const [narration, setNarration] = useState<string>('');
  const [referenceNumber, setReferenceNumber] = useState<string>('');

  // UI state
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Modals state
  const [viewVoucher, setViewVoucher] = useState<{ voucher: any; journalLines: any[] } | null>(null);
  const [deleteModalVoucher, setDeleteModalVoucher] = useState<CashBookVoucher | null>(null);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [printVoucher, setPrintVoucher] = useState<any | null>(null);
  const [printDocType, setPrintDocType] = useState<'receipt' | 'payment'>('receipt');
  const [printFormat, setPrintFormat] = useState<'a5' | '80mm'>('a5');
  const [isPrintPreviewOpen, setIsPrintPreviewOpen] = useState<boolean>(false);
  const [lastSavedVoucher, setLastSavedVoucher] = useState<any | null>(null);
  const [whatsAppModalVoucher, setWhatsAppModalVoucher] = useState<any | null>(null);
  const [whatsAppPhone, setWhatsAppPhone] = useState<string>('');
  const [whatsAppPhoneError, setWhatsAppPhoneError] = useState<string | null>(null);
  const [whatsAppRegisteredPhone, setWhatsAppRegisteredPhone] = useState<string>('');
  const [whatsAppSending, setWhatsAppSending] = useState<boolean>(false);
  const [savingPdf, setSavingPdf] = useState<boolean>(false);
  const [selectedAuditLogSnapshot, setSelectedAuditLogSnapshot] = useState<CashBookAuditLog | null>(null);
  const [selectedRegisterVoucherId, setSelectedRegisterVoucherId] = useState<number | null>(null);
  const ledgerNavLockRef = useRef<number>(0);

  useEffect(() => {
    if (!successMsg) return;
    setWhatsAppModalVoucher(null);
    const timer = window.setTimeout(() => setSuccessMsg(null), 2200);
    return () => window.clearTimeout(timer);
  }, [successMsg]);

  const printableElementRef = useRef<HTMLDivElement | null>(null);

  // Close head account search dropdown when clicking outside
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (headSearchRef.current && !headSearchRef.current.contains(e.target as Node)) {
        setIsHeadSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  // Apply Quick Date Preset
  const handleApplyDatePreset = (preset: 'today' | 'yesterday' | 'week' | 'month' | 'custom') => {
    setActiveDatePreset(preset);
    const now = new Date();
    if (preset === 'today') {
      const d = now.toISOString().slice(0, 10);
      setStartDate(d);
      setEndDate(d);
    } else if (preset === 'yesterday') {
      const y = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      setStartDate(y);
      setEndDate(y);
    } else if (preset === 'week') {
      const w = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      setStartDate(w);
      setEndDate(now.toISOString().slice(0, 10));
    } else if (preset === 'month') {
      const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
      setStartDate(firstDay);
      setEndDate(now.toISOString().slice(0, 10));
    }
  };

  // Fetch Accounts & Reference Data
  const fetchAccounts = useCallback(async () => {
    try {
      const res = await api.getCashBookAccounts();
      setAccountsData(res);
      if (res.defaultCashAccount && !cashBankAccountId) {
        setCashBankAccountId(res.defaultCashAccount.id);
      }
    } catch (err: unknown) {
      console.error(err);
    }
  }, [cashBankAccountId]);

  // Fetch Next Voucher Number
  const fetchNextNumber = useCallback(async () => {
    if (editingVoucherId) return;
    try {
      const res = await api.getCashBookNextNumber();
      setVoucherNumber(res.nextVoucherNumber);
      setSequenceNumber(res.nextSequence);
    } catch {
      setVoucherNumber('001');
      setSequenceNumber(1);
    }
  }, [editingVoucherId]);

  // Fetch Summary & Breakdown
  const fetchSummaryAndBreakdown = useCallback(async () => {
    try {
      setLoading(true);
      const [sumRes, bdownRes] = await Promise.all([
        api.getCashBookSummary({ startDate, endDate }),
        api.getCashBookBreakdown({ startDate, endDate }),
      ]);
      setSummaryData(sumRes);
      setBreakdownData(bdownRes);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate]);

  // Fetch Vouchers List
  const fetchVouchers = useCallback(async () => {
    try {
      const res = await api.getCashBookVouchers({
        q: filterSearch,
        startDate,
        endDate,
        transactionType: filterType,
        category: filterCategory,
        accountId: filterAccount,
        page: registerPage,
        pageSize,
      });
      setVouchers(res.data || []);
      setTotalVouchers(res.totalCount || 0);
    } catch (err: unknown) {
      console.error(err);
    }
  }, [filterSearch, startDate, endDate, filterType, filterCategory, filterAccount, registerPage]);

  // Fetch Audit Logs
  const fetchAuditLogs = useCallback(async () => {
    try {
      const res = await api.getCashBookAuditHistory({ limit: 100 });
      setAuditLogs(res.data || []);
    } catch (err) {
      console.error(err);
    }
  }, []);

  // Initial Load & On Date Change
  useEffect(() => {
    fetchAccounts();
    fetchNextNumber();
  }, [fetchAccounts, fetchNextNumber]);

  useEffect(() => {
    fetchSummaryAndBreakdown();
    fetchVouchers();
    fetchAuditLogs();
  }, [fetchSummaryAndBreakdown, fetchVouchers, fetchAuditLogs]);

  // Keyboard shortcut: F2 to Save/Post, Ctrl+N for New (active only when Cashbook is visible)
  useEffect(() => {
    if (!isActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        handleSaveVoucher();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        handleResetForm();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  // Automatically adjust category and head accounts when transaction type changes
  const handleTransactionTypeChange = (newType: CashBookTransactionType) => {
    setTransactionType(newType);

    if (newType === 'Receipt') {
      setCategory('customer_receipt');
      if (paymentAmountStr && !receiptAmountStr) {
        setReceiptAmountStr(paymentAmountStr);
        setPaymentAmountStr('');
      }
    } else if (newType === 'Payment') {
      setCategory('supplier_payment');
      if (receiptAmountStr && !paymentAmountStr) {
        setPaymentAmountStr(receiptAmountStr);
        setReceiptAmountStr('');
      }
    } else if (newType === 'Expense') {
      setCategory('shop_expense');
      if (receiptAmountStr && !paymentAmountStr) {
        setPaymentAmountStr(receiptAmountStr);
        setReceiptAmountStr('');
      }
    } else if (newType === 'Capital') {
      setCategory('capital_introduced');
    } else if (newType === 'Contra') {
      setCategory('cash_deposit_bank');
    }
  };

  // Amount Handlers ensuring mutual exclusivity
  const handleReceiptAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = sanitizeAmountInput(e.target.value);
    setReceiptAmountStr(raw);
    if (raw) {
      setPaymentAmountStr('');
      if (transactionType === 'Payment' || transactionType === 'Expense') {
        setTransactionType('Receipt');
        setCategory('customer_receipt');
      }
    }
  };

  const handlePaymentAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = sanitizeAmountInput(e.target.value);
    setPaymentAmountStr(raw);
    if (raw) {
      setReceiptAmountStr('');
      if (transactionType === 'Receipt') {
        setTransactionType('Payment');
        setCategory('supplier_payment');
      }
    }
  };

  // Filter accounts list for Head Account dropdown
  const filteredHeadAccounts = useMemo(() => {
    const all = accountsData?.allAccounts || [];
    const q = headAccountSearch.toLowerCase().trim();

    return all.filter((acc) => {
      // If user typed search query, search across name, code, group, phone
      if (q) {
        const matchName = acc.account_name.toLowerCase().includes(q);
        const matchCode = acc.account_code.toLowerCase().includes(q);
        const matchGroup = acc.account_group.toLowerCase().includes(q);
        const matchPhone = acc.phone ? acc.phone.includes(q) : false;
        if (!matchName && !matchCode && !matchGroup && !matchPhone) {
          return false;
        }
      }

      // Category tab filter inside dropdown
      if (accountCategoryFilter === 'Customer') {
        return ['Customer', 'Customer & Supplier'].includes(acc.account_group);
      }
      if (accountCategoryFilter === 'Supplier') {
        return ['Supplier', 'Customer & Supplier'].includes(acc.account_group);
      }
      if (accountCategoryFilter === 'Expense') {
        return ['Electricity', 'Rent', 'Salaries', 'Shop Expenses', 'Other Expenses', 'Expenses'].includes(acc.account_group);
      }
      if (accountCategoryFilter === 'Bank') {
        return ['Bank', 'Cash in Hand'].includes(acc.account_group);
      }
      if (accountCategoryFilter === 'Other') {
        return ['Capital', 'Drawings', 'Other Income', 'Income', 'Liabilities', 'Assets'].includes(acc.account_group);
      }

      return true;
    });
  }, [accountsData?.allAccounts, headAccountSearch, accountCategoryFilter]);

  // Selected Account Objects
  const selectedHeadAccount =
    (accountsData?.allAccounts || []).find((a) => a.id === headAccountId) || null;
  const selectedHeadPartyType = selectedHeadAccount
    ? resolvePartyLedgerType(selectedHeadAccount.account_group, transactionType, category)
    : null;

  const filteredRegisterAccount =
    filterAccount !== 'all'
      ? (accountsData?.allAccounts || []).find((a) => String(a.id) === String(filterAccount)) || null
      : null;
  const filteredRegisterPartyType = filteredRegisterAccount
    ? resolvePartyLedgerType(filteredRegisterAccount.account_group, filterType, filterCategory)
    : null;

  const selectedRegisterVoucher =
    selectedRegisterVoucherId !== null
      ? vouchers.find((v) => v.id === selectedRegisterVoucherId) || null
      : null;
  const selectedRegisterVoucherAccount = selectedRegisterVoucher
    ? (accountsData?.allAccounts || []).find((a) => a.id === selectedRegisterVoucher.head_account_id) ||
      null
    : null;
  const selectedRegisterVoucherPartyType = selectedRegisterVoucher
    ? resolvePartyLedgerType(
        selectedRegisterVoucher.head_group || selectedRegisterVoucherAccount?.account_group,
        selectedRegisterVoucher.transaction_type,
        selectedRegisterVoucher.category
      )
    : null;

  const activePartyForLedger = useMemo(() => {
    if (selectedHeadAccount && selectedHeadPartyType) {
      return {
        id: Number(selectedHeadAccount.id),
        name: String(selectedHeadAccount.account_name || ''),
        partyType: selectedHeadPartyType,
      };
    }
    if (selectedRegisterVoucher && selectedRegisterVoucherPartyType) {
      return {
        id: Number(selectedRegisterVoucher.head_account_id),
        name: String(selectedRegisterVoucher.head_account_name || ''),
        partyType: selectedRegisterVoucherPartyType,
      };
    }
    if (filteredRegisterAccount && filteredRegisterPartyType) {
      return {
        id: Number(filteredRegisterAccount.id),
        name: String(filteredRegisterAccount.account_name || ''),
        partyType: filteredRegisterPartyType,
      };
    }
    return null;
  }, [
    selectedHeadAccount,
    selectedHeadPartyType,
    selectedRegisterVoucher,
    selectedRegisterVoucherPartyType,
    filteredRegisterAccount,
    filteredRegisterPartyType,
  ]);

  const handleOpenPartyLedger = useCallback(
    (
      accountId?: number | null,
      accountGroup?: string | null,
      txType?: string | null,
      cat?: string | null
    ) => {
      const idNum = Number(accountId || 0);
      if (!idNum) return;
      const partyType = resolvePartyLedgerType(accountGroup, txType, cat);
      if (!partyType) return;

      const now = Date.now();
      if (now - ledgerNavLockRef.current < 650) {
        return;
      }
      ledgerNavLockRef.current = now;
      setIsHeadSearchOpen(false);

      if (partyType === 'customer') {
        onNavigateToCustomerLedger?.(idNum);
      } else {
        onNavigateToSupplierLedger?.(idNum);
      }
    },
    [onNavigateToCustomerLedger, onNavigateToSupplierLedger]
  );

  const selectedCashBankAccount =
    (accountsData?.allAccounts || []).find((a) => a.id === cashBankAccountId) ||
    accountsData?.defaultCashAccount ||
    null;

  // Active amounts
  const activeReceiptNum = parseAmountNumber(receiptAmountStr);
  const activePaymentNum = parseAmountNumber(paymentAmountStr);
  const effectiveNetAmt = activeReceiptNum > 0 ? activeReceiptNum : activePaymentNum;

  // Live Balance Calculations Preview
  const headPrevBal = Number(selectedHeadAccount?.current_balance || 0);
  const headPrevType = selectedHeadAccount?.current_balance_type || 'Debit';
  const headPrevSigned = headPrevType === 'Debit' ? headPrevBal : -headPrevBal;

  let headDelta = 0;
  if (effectiveNetAmt > 0) {
    if (activeReceiptNum > 0) {
      headDelta = -activeReceiptNum;
    } else {
      headDelta = activePaymentNum;
    }
  }
  const headNextSigned = headPrevSigned + headDelta;
  const headNextBal = Math.abs(headNextSigned);
  const headNextType = headNextSigned >= 0 ? 'Debit' : 'Credit';

  // Cash / Bank Account Balance Preview
  const cbPrevBal = Number(selectedCashBankAccount?.current_balance || 0);
  const cbPrevType = selectedCashBankAccount?.current_balance_type || 'Debit';
  const cbPrevSigned = cbPrevType === 'Debit' ? cbPrevBal : -cbPrevBal;

  let cbDelta = 0;
  if (effectiveNetAmt > 0) {
    if (activeReceiptNum > 0) {
      cbDelta = activeReceiptNum;
    } else {
      cbDelta = -activePaymentNum;
    }
  }
  const cbNextSigned = cbPrevSigned + cbDelta;
  const cbNextBal = Math.abs(cbNextSigned);
  const cbNextType = cbNextSigned >= 0 ? 'Debit' : 'Credit';

  // Reset Form
  const handleResetForm = () => {
    setEditingVoucherId(null);
    setReceiptAmountStr('');
    setPaymentAmountStr('');
    setNarration('');
    setReferenceNumber('');
    setHeadAccountId(0);
    setHeadAccountSearch('');
    setIsHeadSearchOpen(false);
    fetchNextNumber();
    setErrorMsg(null);
  };

  // Submit / Save Voucher
  const handleSaveVoucher = async () => {
    if (saving) return; // Prevent duplicate rapid clicks

    try {
      setErrorMsg(null);
      setSuccessMsg(null);

      if (!headAccountId) {
        setErrorMsg('Please select an Account Name using the search dropdown.');
        return;
      }
      if (!cashBankAccountId) {
        setErrorMsg('Please select a Cash / Bank Account.');
        return;
      }
      if (headAccountId === cashBankAccountId) {
        setErrorMsg('Head Account and Cash/Bank Account cannot be the same account.');
        return;
      }

      const recAmt = parseAmountNumber(receiptAmountStr);
      const payAmt = parseAmountNumber(paymentAmountStr);

      if (recAmt <= 0 && payAmt <= 0) {
        setErrorMsg('Please enter either a Receipt Amount or a Payment Amount greater than Rs. 0.00.');
        return;
      }

      if (recAmt > 0 && payAmt > 0) {
        setErrorMsg('A single voucher cannot have both Receipt and Payment amounts simultaneously.');
        return;
      }

      setSaving(true);

      const netAmount = recAmt > 0 ? recAmt : payAmt;
      const derivedType: CashBookTransactionType =
        transactionType === 'Contra'
          ? 'Contra'
          : transactionType === 'Capital'
          ? 'Capital'
          : recAmt > 0
          ? 'Receipt'
          : transactionType === 'Expense'
          ? 'Expense'
          : 'Payment';

      const payload = {
        voucher_date: voucherDate,
        transaction_type: derivedType,
        category,
        head_account_id: headAccountId,
        cash_bank_account_id: cashBankAccountId,
        receipt_amount: recAmt,
        payment_amount: payAmt,
        net_amount: netAmount,
        narration: narration.trim(),
        reference_number: referenceNumber.trim(),
      };

      if (editingVoucherId) {
        const res = await api.updateCashBookVoucher(editingVoucherId, payload);
        if (res?.voucher) {
          setLastSavedVoucher(res.voucher);
        }
        setSuccessMsg(`Voucher #${voucherNumber} updated and double-entry ledger reconciled successfully.`);
      } else {
        const res = await api.createCashBookVoucher(payload);
        if (res?.voucher) {
          setLastSavedVoucher(res.voucher);
        }
        const postedNo = res.voucher?.voucher_number || voucherNumber;
        setSuccessMsg(`Voucher #${postedNo} saved successfully. Transaction recorded in Cash Book register.`);
      }

      handleResetForm();
      await Promise.all([fetchAccounts(), fetchSummaryAndBreakdown(), fetchVouchers(), fetchAuditLogs()]);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // Edit Voucher Handler
  const handleLoadVoucherToEdit = (v: CashBookVoucher) => {
    setEditingVoucherId(v.id);
    setVoucherNumber(v.voucher_number);
    setSequenceNumber(v.sequence_number);
    setVoucherDate(v.voucher_date);
    setTransactionType(v.transaction_type);
    setCategory(v.category);
    setHeadAccountId(v.head_account_id);
    setHeadAccountSearch(v.head_account_name);
    setCashBankAccountId(v.cash_bank_account_id);

    if (v.receipt_amount > 0) {
      setReceiptAmountStr(String(v.receipt_amount));
      setPaymentAmountStr('');
    } else {
      setPaymentAmountStr(String(v.payment_amount));
      setReceiptAmountStr('');
    }

    setNarration(v.narration || '');
    setReferenceNumber(v.reference_number || '');
    setViewVoucher(null); // Close modal if editing from view
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setSuccessMsg(`Loaded Voucher #${v.voucher_number} for editing. Make modifications and click Update Voucher.`);
  };

  // Delete Voucher Handler (Admin Only)
  const handleConfirmDeleteVoucher = async () => {
    if (!deleteModalVoucher) return;
    if (!isAdmin) {
      setErrorMsg('Access Denied: Only Administrator or Super Admin can delete vouchers.');
      setDeleteModalVoucher(null);
      return;
    }

    try {
      setIsDeleting(true);
      await api.deleteCashBookVoucher(deleteModalVoucher.id);
      setSuccessMsg(`Voucher #${deleteModalVoucher.voucher_number} deleted and double-entry accounting reversed.`);
      setDeleteModalVoucher(null);
      await Promise.all([fetchAccounts(), fetchSummaryAndBreakdown(), fetchVouchers(), fetchAuditLogs()]);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsDeleting(false);
    }
  };

  // View Voucher Details
  const handleOpenViewVoucher = async (id: number) => {
    try {
      const res = await api.getCashBookVoucher(id);
      setViewVoucher(res);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  // Open Print Preview for any saved or active voucher (never creates duplicate transactions)
  const handleOpenPrintPreview = async (
    v: any,
    explicitDocType?: 'receipt' | 'payment',
    explicitFormat?: 'a5' | '80mm'
  ) => {
    if (!v) return;
    const recAmt = Number(v.receipt_amount ?? (explicitDocType === 'receipt' ? v.amount || v.net_amount : 0) ?? 0);
    const payAmt = Number(v.payment_amount ?? (explicitDocType === 'payment' ? v.amount || v.net_amount : 0) ?? 0);
    const resolvedDocType: 'receipt' | 'payment' =
      explicitDocType ||
      (recAmt > 0 || v.transaction_type === 'Receipt' ? 'receipt' : 'payment');

    setPrintDocType(resolvedDocType);
    if (explicitFormat) {
      setPrintFormat(explicitFormat);
    }
    setPrintVoucher(v);
    setIsPrintPreviewOpen(true);

    // If this is a saved voucher id and does not yet carry head_previous_balance, enrich read-only from API
    if (v.id && !v.is_live_form_preview && v.head_previous_balance === undefined) {
      try {
        const fullRes = await api.getCashBookVoucher(Number(v.id));
        if (fullRes?.voucher) {
          setPrintVoucher(fullRes.voucher);
        }
      } catch {
        // Fallback balance math handles offline mode seamlessly
      }
    }
  };

  // Trigger Print Receipt or Print Payment from the main entry bar without creating duplicates
  const handlePrintFromEntryBar = (docType: 'receipt' | 'payment') => {
    setErrorMsg(null);
    const hasFormEntry = headAccountId > 0 && (activeReceiptNum > 0 || activePaymentNum > 0);

    // 1. If user is editing an existing voucher or has filled in the current entry form, preview that transaction
    if (hasFormEntry) {
      const existingSaved = editingVoucherId
        ? vouchers.find((v) => v.id === editingVoucherId)
        : null;
      const formAmount =
        docType === 'receipt'
          ? activeReceiptNum > 0
            ? activeReceiptNum
            : activePaymentNum
          : activePaymentNum > 0
          ? activePaymentNum
          : activeReceiptNum;

      const cbGroup = selectedCashBankAccount?.account_group || 'Cash in Hand';
      const cbName = selectedCashBankAccount?.account_name || 'Cash in Hand';
      const isBank = cbGroup === 'Bank' || cbName.toLowerCase().includes('bank');
      const paymentModeLabel = isBank
        ? referenceNumber.trim()
          ? `Bank (${cbName} • Ref: ${referenceNumber.trim()})`
          : `Bank (${cbName})`
        : `Cash (${cbName})`;

      // Compute preview balance for the selected head account
      const deltaSigned = docType === 'receipt' ? -formAmount : formAmount;
      const nextSigned = headPrevSigned + deltaSigned;
      const nextBal = Math.abs(nextSigned);
      const nextType: 'Debit' | 'Credit' = nextSigned >= 0 ? 'Debit' : 'Credit';

      const previewObj = {
        id: editingVoucherId || 0,
        is_live_form_preview: !editingVoucherId,
        voucher_number: existingSaved?.voucher_number || voucherNumber,
        voucher_date: voucherDate,
        transaction_type: docType === 'receipt' ? 'Receipt' : 'Payment',
        category,
        head_account_id: headAccountId,
        head_account_code: selectedHeadAccount?.account_code || existingSaved?.head_account_code || '—',
        head_account_name: selectedHeadAccount?.account_name || existingSaved?.head_account_name || headAccountSearch || '—',
        cash_bank_account_id: cashBankAccountId,
        cash_bank_account_code: selectedCashBankAccount?.account_code || '—',
        cash_bank_account_name: cbName,
        cb_group: cbGroup,
        payment_mode_label: paymentModeLabel,
        receipt_amount: docType === 'receipt' ? formAmount : 0,
        payment_amount: docType === 'payment' ? formAmount : 0,
        net_amount: formAmount,
        narration: narration.trim(),
        reference_number: referenceNumber.trim(),
        head_previous_balance: existingSaved?.head_previous_balance ?? headPrevBal,
        head_previous_balance_type: existingSaved?.head_previous_balance_type ?? headPrevType,
        head_current_balance: existingSaved?.head_current_balance ?? nextBal,
        head_current_balance_type: existingSaved?.head_current_balance_type ?? nextType,
      };
      handleOpenPrintPreview(previewObj, docType);
      return;
    }

    // 2. Otherwise, automatically use the latest saved Receipt or Payment voucher (reprint without duplicate)
    if (
      lastSavedVoucher &&
      ((docType === 'receipt' && Number(lastSavedVoucher.receipt_amount || 0) > 0) ||
        (docType === 'payment' && Number(lastSavedVoucher.payment_amount || 0) > 0))
    ) {
      handleOpenPrintPreview(lastSavedVoucher, docType);
      return;
    }

    const matchingSaved = vouchers.find((v) =>
      docType === 'receipt'
        ? Number(v.receipt_amount || 0) > 0 || v.transaction_type === 'Receipt'
        : Number(v.payment_amount || 0) > 0 || v.transaction_type === 'Payment' || v.transaction_type === 'Expense'
    );

    if (matchingSaved) {
      handleOpenPrintPreview(matchingSaved, docType);
      return;
    }

    if (vouchers.length > 0) {
      handleOpenPrintPreview(vouchers[0], docType);
      return;
    }

    setErrorMsg(
      docType === 'receipt'
        ? 'Select an Account and enter a Receipt Amount (or select a saved Receipt Voucher from the register) to print a Receipt Voucher.'
        : 'Select an Account and enter a Payment Amount (or select a saved Payment Voucher from the register) to print a Payment Voucher.'
    );
  };

  const resolveVoucherPartyName = useCallback(
    (v: any): string => {
      if (!v) return 'Party';
      return (
        String(
          v.head_account_name ||
            v.head_name ||
            v.payer_name ||
            v.payee_name ||
            selectedHeadAccount?.account_name ||
            ''
        ).trim() || 'Party'
      );
    },
    [selectedHeadAccount]
  );

  const resolveVoucherPartyPhone = useCallback(
    (v: any): string => {
      if (!v) return '';
      const direct = String(
        v.head_phone || v.party_phone || v.phone || v.mobile || v.whatsapp_number || ''
      ).trim();
      if (direct) return direct;

      const allAccs = accountsData?.allAccounts || [];
      const matched = allAccs.find(
        (a: any) =>
          (v.head_account_id && Number(a.id) === Number(v.head_account_id)) ||
          (v.head_account_code &&
            String(a.account_code || '').toLowerCase() ===
              String(v.head_account_code).toLowerCase()) ||
          (v.head_account_name &&
            String(a.account_name || '').toLowerCase() ===
              String(v.head_account_name).toLowerCase())
      );
      return String(
        matched?.phone || (matched as any)?.mobile || (matched as any)?.whatsapp_number || ''
      ).trim();
    },
    [accountsData]
  );

  const resolveVoucherPartyPhoneAsync = useCallback(
    async (v: any): Promise<string> => {
      const syncPhone = resolveVoucherPartyPhone(v);
      if (normalizeWhatsAppNumber(syncPhone)) return syncPhone;

      const headId = Number(v?.head_account_id || 0);
      if (headId > 0) {
        try {
          const localAccounts = await offlineStorage.getAll<any>('accounts');
          const matched = localAccounts.find((a) => Number(a?.id) === headId);
          const phone = String(
            matched?.phone || matched?.mobile || matched?.whatsapp_number || ''
          ).trim();
          if (phone) return phone;
        } catch {
          // ignore IndexedDB lookup failure
        }
      }
      return syncPhone;
    },
    [resolveVoucherPartyPhone]
  );

  // Execute Print from Preview Modal
  const handleExecutePrintNow = (
    overrideFormat?: 'a5' | '80mm',
    overrideDocType?: 'receipt' | 'payment'
  ) => {
    if (!printVoucher) return;
    const activeFmt = overrideFormat || printFormat;
    const activeDocType = overrideDocType || printDocType;
    if (overrideFormat && overrideFormat !== printFormat) {
      setPrintFormat(overrideFormat);
    }
    if (overrideDocType && overrideDocType !== printDocType) {
      setPrintDocType(overrideDocType);
    }
    const pdfBaseTitle = buildCashbookVoucherPdfFilename(
      printVoucher.voucher_number || voucherNumber,
      resolveVoucherPartyName(printVoucher)
    ).replace(/\.pdf$/i, '');
    setTimeout(() => {
      executePrintElement(printableElementRef.current, {
        title: pdfBaseTitle,
        paperSize: activeFmt,
        profileId: activeFmt === '80mm' ? 'thermal-80mm' : 'a5-voucher',
        margin: activeFmt === '80mm' ? 'none' : 'compact',
        copies: 1,
        showPageNumbers: false,
      });
    }, 80);
  };

  // Direct Save/Download Voucher PDF with automatic filename: Voucher_[VoucherNumber]_[PartyName].pdf
  const handleDownloadVoucherPdf = async () => {
    if (!printVoucher || !printableElementRef.current) return;
    const filename = buildCashbookVoucherPdfFilename(
      printVoucher.voucher_number || voucherNumber,
      resolveVoucherPartyName(printVoucher)
    );
    try {
      setSavingPdf(true);
      const { blob } = await generatePdfFromPrintElement(printableElementRef.current, {
        filename,
        paperSize: printFormat === '80mm' ? '80mm' : 'a5',
        orientation: 'portrait',
      });
      triggerPdfDownload(blob, filename);
    } catch {
      // fallback to print dialog with standardized title
      handleExecutePrintNow();
    } finally {
      setSavingPdf(false);
    }
  };

  const executeCashBookWhatsAppSend = async (v: any, normalizedPhone: string) => {
    const isRec = Number(v?.receipt_amount || 0) > 0 || v?.transaction_type === 'Receipt';
    const vNo = v?.voucher_number || voucherNumber || '0';
    const partyName = resolveVoucherPartyName(v);
    const filename = buildCashbookVoucherPdfFilename(vNo, partyName);

    const message =
      `*ABRAR MEDICAL STORE*\n` +
      `*${isRec ? 'Receipt Voucher' : 'Payment Voucher'} #${vNo}*\n` +
      `--------------------------------\n` +
      `Date: ${formatAppDate(v.voucher_date)}\n` +
      `Type: ${v.transaction_type} (${String(v.category || '').replace(/_/g, ' ').toUpperCase()})\n` +
      `Party / Account: ${partyName}\n` +
      `Cash/Bank: ${v.cash_bank_account_name}\n` +
      `Amount: ${formatPKR(v.net_amount)}\n` +
      (v.narration ? `Details: ${v.narration}\n` : '') +
      `--------------------------------\n` +
      `Thank you for your business!\n` +
      `Abrar Medical Store, Main Bazar`;

    try {
      setWhatsAppSending(true);
      // Ensure printableElementRef is mounted for the selected voucher before PDF capture
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, 60))
      );
      if (printableElementRef.current) {
        const { file, blob } = await generatePdfFromPrintElement(printableElementRef.current, {
          filename,
          paperSize: printFormat === '80mm' ? '80mm' : 'a5',
          orientation: 'portrait',
        });
        await sharePdfFileViaWhatsApp({
          file,
          blob,
          filename,
          title: `Voucher #${vNo} - ${partyName}`,
          message,
          normalizedPhone,
        });
      }
    } catch {
      // ignore error
    } finally {
      setWhatsAppSending(false);
    }
  };

  // Smart WhatsApp Number Detection with Manual Entry (never overwrites registered party phone)
  const handleOpenWhatsApp = async (v: any, forceManualPrompt = false) => {
    const isRec = Number(v?.receipt_amount || 0) > 0 || v?.transaction_type === 'Receipt';
    setPrintDocType(isRec ? 'receipt' : 'payment');
    setPrintVoucher(v);

    const regPhone = await resolveVoucherPartyPhoneAsync(v);
    const normalizedReg = normalizeWhatsAppNumber(regPhone);

    if (normalizedReg && !forceManualPrompt) {
      setWhatsAppModalVoucher(null);
      await executeCashBookWhatsAppSend(v, normalizedReg);
      return;
    }

    setWhatsAppRegisteredPhone(regPhone);
    setWhatsAppPhone(forceManualPrompt ? '' : regPhone || '');
    setWhatsAppPhoneError(
      !forceManualPrompt && regPhone && !normalizedReg
        ? `Registered number "${regPhone}" is invalid. Please enter a valid mobile number (e.g. 03001234567).`
        : null
    );
    setWhatsAppModalVoucher(v);
  };

  const handleSendWhatsApp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!whatsAppModalVoucher) return;
    const v = whatsAppModalVoucher;
    const normalizedPhone = normalizeWhatsAppNumber(whatsAppPhone);

    if (!normalizedPhone) {
      setWhatsAppPhoneError(
        'Please enter a valid mobile number (e.g. 03001234567 or 923001234567).'
      );
      return;
    }

    setWhatsAppPhoneError(null);
    setWhatsAppModalVoucher(null);
    await executeCashBookWhatsAppSend(v, normalizedPhone);
  };

  // Export Register to Excel
  const handleExportExcel = () => {
    const rows = vouchers.map((v) => ({
      'Voucher #': v.voucher_number,
      Date: v.voucher_date,
      Type: v.transaction_type,
      Category: v.category.replace(/_/g, ' '),
      'Head Account': v.head_account_name,
      'Cash / Bank Account': v.cash_bank_account_name,
      'Receipt (PKR)': v.receipt_amount || 0,
      'Payment (PKR)': v.payment_amount || 0,
      Narration: v.narration,
      'Reference #': v.reference_number,
      Status: v.status,
    }));

    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Cash Book Register');
    XLSX.writeFile(wb, `AMS_Cash_Book_${startDate}_to_${endDate}.xlsx`);
  };

  const totalPages = Math.max(1, Math.ceil(totalVouchers / pageSize));

  return (
    <div className="space-y-4">
      <div className={isPrintPreviewOpen ? 'space-y-4 print:hidden' : 'space-y-4'}>
      {/* ================= 1. TOP HEADER & SUMMARY KPI STRIP ================= */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-500 text-white flex items-center justify-center font-bold shadow-md shadow-emerald-500/20">
              <Wallet className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base font-black text-slate-900 tracking-tight flex items-center gap-2">
                Cash Book & Accounting Module
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold border border-emerald-200 uppercase">
                  Continuous Double-Entry
                </span>
              </h1>
              <p className="text-xs text-slate-500">
                Abrar Medical Store • Receipts, Payments, Bank Transfers & Continuous Sequence Day Book
              </p>
            </div>
          </div>

          {/* Quick Date Presets & Filter */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
              {(['today', 'yesterday', 'week', 'month', 'custom'] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleApplyDatePreset(preset)}
                  className={`px-2.5 py-1 rounded-md font-bold capitalize cursor-pointer transition-colors ${
                    activeDatePreset === preset
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-lg px-2 py-1 font-mono text-[11px]">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={startDate}
                onChange={(e) => {
                  setActiveDatePreset('custom');
                  setStartDate(e.target.value);
                }}
                className="outline-none text-slate-800 font-semibold cursor-pointer"
              />
              <span className="text-slate-400 font-sans">to</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => {
                  setActiveDatePreset('custom');
                  setEndDate(e.target.value);
                }}
                className="outline-none text-slate-800 font-semibold cursor-pointer"
              />
            </div>
          </div>
        </div>

        {/* KPI Strip */}
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-2 pt-2 border-t border-slate-100 text-xs">
          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
            <div className="text-[10px] font-bold uppercase text-slate-500">Opening Cash (B/F)</div>
            <div className="text-sm font-black font-mono text-slate-800 mt-0.5">
              {formatPKR(summaryData?.openingCashBalance || 0)}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
            <div className="text-[10px] font-bold uppercase text-emerald-700">Cash Received (+)</div>
            <div className="text-sm font-black font-mono text-emerald-800 mt-0.5">
              {formatPKR(summaryData?.totalCashReceived || 0)}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200">
            <div className="text-[10px] font-bold uppercase text-rose-700">Cash Paid (-)</div>
            <div className="text-sm font-black font-mono text-rose-800 mt-0.5">
              {formatPKR(summaryData?.totalCashPaid || 0)}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-teal-50 border border-teal-200">
            <div className="text-[10px] font-bold uppercase text-teal-800">Closing Cash (C/F)</div>
            <div className="text-sm font-black font-mono text-teal-900 mt-0.5">
              {formatPKR(summaryData?.closingCashBalance || 0)}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
            <div className="text-[10px] font-bold uppercase text-slate-500">Opening Bank (B/F)</div>
            <div className="text-sm font-black font-mono text-slate-800 mt-0.5">
              {formatPKR(summaryData?.openingBankBalance || 0)}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-sky-50 border border-sky-200">
            <div className="text-[10px] font-bold uppercase text-sky-700">Bank Deposits / In</div>
            <div className="text-sm font-black font-mono text-sky-800 mt-0.5">
              {formatPKR((summaryData?.totalBankDeposits || 0) + (summaryData?.totalBankReceipts || 0))}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
            <div className="text-[10px] font-bold uppercase text-amber-700">Bank Outflows</div>
            <div className="text-sm font-black font-mono text-amber-800 mt-0.5">
              {formatPKR((summaryData?.totalBankWithdrawals || 0) + (summaryData?.totalBankPayments || 0))}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200">
            <div className="text-[10px] font-bold uppercase text-blue-800">Closing Bank (C/F)</div>
            <div className="text-sm font-black font-mono text-blue-900 mt-0.5">
              {formatPKR(summaryData?.closingBankBalance || 0)}
            </div>
          </div>
        </div>
      </div>

      {/* Notifications */}
      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span className="font-semibold">{errorMsg}</span>
          </div>
          <button type="button" onClick={() => setErrorMsg(null)} className="p-1 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMsg && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-semibold">{successMsg}</span>
          </div>
          <button type="button" onClick={() => setSuccessMsg(null)} className="p-1 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* ================= 2. UNIFIED RECEIPT / PAYMENT ENTRY SCREEN ================= */}
      <div className={`bg-white rounded-2xl border ${editingVoucherId ? 'border-amber-400 ring-2 ring-amber-400/20' : 'border-slate-200'} shadow-sm p-4 text-xs space-y-4`}>
        {/* Top Header of Form */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-white font-mono font-black text-xs flex items-center gap-1.5 shadow-xs">
              <Receipt className="w-3.5 h-3.5 text-amber-400" />
              VOUCHER #{voucherNumber}
            </span>
            {editingVoucherId ? (
              <span className="px-2.5 py-1 rounded-lg bg-amber-500 text-white font-bold text-xs flex items-center gap-1 animate-pulse">
                <Pencil className="w-3.5 h-3.5" />
                EDITING SAVED VOUCHER #{voucherNumber}
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-semibold">
                Continuous Sequence (Never resets daily)
              </span>
            )}
            <div className="flex items-center gap-1 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1">
              <span className="text-[10px] font-bold text-slate-500 uppercase">Date:</span>
              <input
                type="date"
                value={voucherDate}
                onChange={(e) => setVoucherDate(e.target.value)}
                className="font-mono text-xs font-bold text-slate-900 outline-none bg-transparent cursor-pointer"
              />
            </div>
          </div>

          {/* Transaction Type Buttons */}
          <div className="flex flex-wrap items-center gap-1">
            {(['Receipt', 'Payment', 'Contra', 'Expense', 'Capital'] as const).map((type) => {
              const isActive = transactionType === type;
              let activeClass = 'bg-slate-900 text-white';
              if (type === 'Receipt') activeClass = 'bg-emerald-600 text-white shadow-xs';
              if (type === 'Payment') activeClass = 'bg-rose-600 text-white shadow-xs';
              if (type === 'Contra') activeClass = 'bg-purple-600 text-white shadow-xs';
              if (type === 'Expense') activeClass = 'bg-amber-600 text-white shadow-xs';
              if (type === 'Capital') activeClass = 'bg-blue-600 text-white shadow-xs';

              return (
                <button
                  key={type}
                  type="button"
                  onClick={() => handleTransactionTypeChange(type)}
                  className={`px-3 py-1.5 rounded-xl font-black text-xs cursor-pointer transition-all ${
                    isActive ? activeClass : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {type}
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Entry Inputs Grid */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5">
          {/* 1. Category */}
          <div className="md:col-span-3">
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
              Transaction Category
            </label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as CashBookCategory)}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
            >
              {transactionType === 'Receipt' && (
                <>
                  <option value="customer_receipt">Customer Receipt (Payment Received)</option>
                  <option value="other_receipt">Other Income / Direct Inflow</option>
                </>
              )}
              {transactionType === 'Payment' && (
                <>
                  <option value="supplier_payment">Supplier Payment (Vendor Disbursement)</option>
                  <option value="other_payment">Other Payment / General Outflow</option>
                  <option value="drawings">Owner Drawings (-)</option>
                </>
              )}
              {transactionType === 'Expense' && (
                <>
                  <option value="shop_expense">Shop Expense (Electricity, Rent, Salaries, Misc)</option>
                </>
              )}
              {transactionType === 'Capital' && (
                <>
                  <option value="capital_introduced">Owner Capital Introduced (+)</option>
                  <option value="drawings">Owner Drawings (-)</option>
                </>
              )}
              {transactionType === 'Contra' && (
                <>
                  <option value="cash_deposit_bank">Cash Deposit into Bank (Cash → Bank)</option>
                  <option value="cash_withdrawal_bank">Cash Withdrawal from Bank (Bank → Cash)</option>
                  <option value="bank_transfer">Bank-to-Bank Transfer</option>
                </>
              )}
            </select>
          </div>

          {/* 2. Fast Searchable Account Name Dropdown */}
          <div className="md:col-span-5 relative" ref={headSearchRef}>
            <label className="block text-[10px] font-bold uppercase text-slate-600 mb-1 flex items-center justify-between gap-2">
              <span>Account Name (Search Customer / Supplier / Expense / Bank) *</span>
              <div className="flex items-center gap-1.5 shrink-0">
                {selectedHeadAccount && (
                  <span className="font-mono text-[9px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-600">
                    {selectedHeadAccount.account_code}
                  </span>
                )}
                {selectedHeadAccount && selectedHeadPartyType && (
                  <button
                    type="button"
                    onClick={() =>
                      handleOpenPartyLedger(
                        selectedHeadAccount.id,
                        selectedHeadAccount.account_group,
                        transactionType,
                        category
                      )
                    }
                    className="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[10px] normal-case inline-flex items-center gap-1 cursor-pointer shadow-2xs transition-colors"
                    title={`Open ${selectedHeadPartyType === 'customer' ? 'Customer' : 'Supplier'} Ledger for ${selectedHeadAccount.account_name} (or double-click name)`}
                  >
                    <BookOpen className="w-3 h-3" />
                    Open Ledger
                  </button>
                )}
              </div>
            </label>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
              <input
                type="text"
                value={headAccountSearch || selectedHeadAccount?.account_name || ''}
                onFocus={() => {
                  setIsHeadSearchOpen(true);
                  if (selectedHeadAccount && !headAccountSearch) {
                    setHeadAccountSearch(selectedHeadAccount.account_name);
                  }
                }}
                onDoubleClick={() => {
                  if (selectedHeadAccount && selectedHeadPartyType) {
                    handleOpenPartyLedger(
                      selectedHeadAccount.id,
                      selectedHeadAccount.account_group,
                      transactionType,
                      category
                    );
                  }
                }}
                onChange={(e) => {
                  setHeadAccountSearch(e.target.value);
                  setIsHeadSearchOpen(true);
                  if (headAccountId && e.target.value !== selectedHeadAccount?.account_name) {
                    setHeadAccountId(0);
                  }
                }}
                title={
                  selectedHeadAccount && selectedHeadPartyType
                    ? 'Double-click to open Customer/Supplier Ledger'
                    : undefined
                }
                placeholder="Type name (e.g. walk-in, rafiq), code (e.g. Cus-001) or group..."
                className="w-full pl-9 pr-8 py-2 rounded-xl border border-slate-300 font-bold text-slate-900 placeholder:text-slate-400 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
              />
              {selectedHeadAccount ? (
                <button
                  type="button"
                  onClick={() => {
                    setHeadAccountId(0);
                    setHeadAccountSearch('');
                    setIsHeadSearchOpen(true);
                  }}
                  className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                  title="Clear account"
                >
                  <X className="w-4 h-4" />
                </button>
              ) : null}
            </div>

            {/* Fast Dropdown Options */}
            {isHeadSearchOpen && (
              <div className="absolute z-40 left-0 right-0 mt-1 max-h-72 overflow-y-auto bg-white rounded-xl border border-slate-300 shadow-2xl p-2 text-xs space-y-1.5 animate-in fade-in zoom-in-95">
                {/* Category quick filter chips inside dropdown */}
                <div className="flex items-center gap-1 pb-1.5 border-b border-slate-100 overflow-x-auto text-[10px]">
                  {(['ALL', 'Customer', 'Supplier', 'Expense', 'Bank', 'Other'] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setAccountCategoryFilter(cat)}
                      className={`px-2 py-0.5 rounded-md font-bold whitespace-nowrap cursor-pointer ${
                        accountCategoryFilter === cat ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>

                <div className="text-[10px] text-slate-400 px-1 font-semibold flex justify-between">
                  <span>Found {filteredHeadAccounts.length} matching accounts</span>
                  <span>Click to select</span>
                </div>

                <div className="space-y-0.5 max-h-56 overflow-y-auto">
                  {filteredHeadAccounts.length === 0 ? (
                    <div className="p-4 text-center text-slate-400">
                      No accounts found matching "{headAccountSearch}". Try typing a different keyword or code.
                    </div>
                  ) : (
                    filteredHeadAccounts.map((acc) => {
                      let badgeBg = 'bg-slate-100 text-slate-700';
                      if (acc.account_group.includes('Customer')) badgeBg = 'bg-emerald-100 text-emerald-800';
                      if (acc.account_group.includes('Supplier')) badgeBg = 'bg-rose-100 text-rose-800';
                      if (acc.account_group.includes('Expense') || acc.account_group === 'Electricity' || acc.account_group === 'Rent') badgeBg = 'bg-amber-100 text-amber-800';
                      if (acc.account_group === 'Bank') badgeBg = 'bg-sky-100 text-sky-800';

                      return (
                        <div
                          key={acc.id}
                          onClick={() => {
                            setHeadAccountId(acc.id);
                            setHeadAccountSearch(acc.account_name);
                            setIsHeadSearchOpen(false);
                          }}
                          className={`p-2 rounded-lg hover:bg-emerald-50/70 flex items-center justify-between cursor-pointer border border-transparent hover:border-emerald-200 transition-colors ${
                            acc.id === headAccountId ? 'bg-emerald-50 border-emerald-300' : ''
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <span className={`px-1.5 py-0.5 rounded text-[9px] font-black font-mono uppercase ${badgeBg}`}>
                              {acc.account_code}
                            </span>
                            <div>
                              <div className="font-black text-slate-900">{acc.account_name}</div>
                              <div className="text-[10px] text-slate-500 font-mono">
                                {acc.account_group} {acc.phone ? `• 📞 ${acc.phone}` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="text-right font-mono">
                            <div className="font-black text-slate-900">{formatPKR(acc.current_balance)}</div>
                            <div className="text-[9px] text-slate-400 uppercase font-bold">
                              {acc.current_balance_type || 'Debit'}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 3. Cash / Bank Account */}
          <div className="md:col-span-4">
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
              Cash / Bank Account (Default: Cash in Hand) *
            </label>
            <select
              value={cashBankAccountId}
              onChange={(e) => setCashBankAccountId(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
            >
              {(accountsData?.cashAccounts || []).map((c) => (
                <option key={c.id} value={c.id}>
                  💵 {c.account_name} ({formatPKR(c.current_balance)})
                </option>
              ))}
              {(accountsData?.bankAccounts || []).map((b) => (
                <option key={b.id} value={b.id}>
                  🏦 {b.account_name} ({formatPKR(b.current_balance)})
                </option>
              ))}
            </select>
          </div>

          {/* 4. Receipt Amount & Payment Amount - Distinct & Mutually Exclusive */}
          <div className="md:col-span-3">
            <label className="block text-[10px] font-bold uppercase text-emerald-700 mb-1 flex items-center justify-between">
              <span className="flex items-center gap-1">
                <ArrowDownRight className="w-3.5 h-3.5" />
                Receipt Amount (Dr Inflow)
              </span>
              <span className="text-[9px] text-slate-400">Rs.</span>
            </label>
            <input
              type="text"
              inputMode="decimal"
              value={receiptAmountStr}
              onChange={handleReceiptAmountChange}
              placeholder="0.00"
              className="w-full px-3 py-2 rounded-xl border border-emerald-400 font-mono font-black text-sm text-emerald-800 bg-emerald-50/20 text-right focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
            />
          </div>

          <div className="md:col-span-3">
            <label className="block text-[10px] font-bold uppercase text-rose-700 mb-1 flex items-center justify-between">
              <span className="flex items-center gap-1">
                <ArrowUpRight className="w-3.5 h-3.5" />
                Payment Amount (Cr Outflow)
              </span>
              <span className="text-[9px] text-slate-400">Rs.</span>
            </label>
            <input
              type="text"
              inputMode="decimal"
              value={paymentAmountStr}
              onChange={handlePaymentAmountChange}
              placeholder="0.00"
              className="w-full px-3 py-2 rounded-xl border border-rose-400 font-mono font-black text-sm text-rose-800 bg-rose-50/20 text-right focus:ring-2 focus:ring-rose-500/20 focus:border-rose-500"
            />
          </div>

          {/* 5. Narration */}
          <div className="md:col-span-4">
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
              Details / Narration
            </label>
            <input
              type="text"
              value={narration}
              onChange={(e) => setNarration(e.target.value)}
              placeholder="e.g. Cash collection against invoice, Electricity bill, Vendor payment..."
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-slate-800 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
            />
          </div>

          {/* 6. Reference Number */}
          <div className="md:col-span-2">
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
              Reference / Cheque #
            </label>
            <input
              type="text"
              value={referenceNumber}
              onChange={(e) => setReferenceNumber(e.target.value)}
              placeholder="Optional Ref / Slip #"
              className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono text-slate-800 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
            />
          </div>
        </div>

        {/* Live Balance Preview Strip */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
          {/* Head Account Balance */}
          <div className="flex items-center justify-between text-xs gap-2">
            <div className="min-w-0 flex items-center gap-2 flex-wrap">
              <div>
                <span className="font-bold text-slate-700">Account: </span>
                <span
                  onDoubleClick={() => {
                    if (selectedHeadAccount && selectedHeadPartyType) {
                      handleOpenPartyLedger(
                        selectedHeadAccount.id,
                        selectedHeadAccount.account_group,
                        transactionType,
                        category
                      );
                    }
                  }}
                  className={`font-black text-slate-900 ${
                    selectedHeadAccount && selectedHeadPartyType
                      ? 'cursor-pointer hover:text-indigo-700 hover:underline decoration-indigo-400 underline-offset-2'
                      : ''
                  }`}
                  title={
                    selectedHeadAccount && selectedHeadPartyType
                      ? 'Double-click to open complete ledger'
                      : undefined
                  }
                >
                  {selectedHeadAccount?.account_name || 'No account selected'}
                </span>
              </div>
              {selectedHeadAccount && selectedHeadPartyType && (
                <button
                  type="button"
                  onClick={() =>
                    handleOpenPartyLedger(
                      selectedHeadAccount.id,
                      selectedHeadAccount.account_group,
                      transactionType,
                      category
                    )
                  }
                  className="px-2 py-0.5 rounded-md bg-indigo-50 hover:bg-indigo-600 text-indigo-700 hover:text-white border border-indigo-200 font-bold text-[10px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <BookOpen className="w-3 h-3" />
                  Open Ledger
                </button>
              )}
            </div>
            <div className="flex items-center gap-3 font-mono">
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Previous</span>
                <span className="font-bold text-slate-700">{formatPKR(headPrevBal)} ({headPrevType})</span>
              </div>
              <span className="text-slate-400 font-sans">→</span>
              <div>
                <span className="text-[10px] text-emerald-600 block uppercase font-bold">New Balance</span>
                <span className="font-black text-emerald-800">{formatPKR(headNextBal)} ({headNextType})</span>
              </div>
            </div>
          </div>

          {/* Cash / Bank Account Balance */}
          <div className="flex items-center justify-between text-xs border-t md:border-t-0 md:border-l border-slate-200 md:pl-4 pt-2 md:pt-0">
            <div>
              <span className="font-bold text-slate-700">Cash/Bank: </span>
              <span className="font-black text-slate-900">
                {selectedCashBankAccount?.account_name || 'Cash in Hand'}
              </span>
            </div>
            <div className="flex items-center gap-3 font-mono">
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Previous</span>
                <span className="font-bold text-slate-700">{formatPKR(cbPrevBal)} ({cbPrevType})</span>
              </div>
              <span className="text-slate-400 font-sans">→</span>
              <div>
                <span className="text-[10px] text-teal-600 block uppercase font-bold">New Balance</span>
                <span className="font-black text-teal-800">{formatPKR(cbNextBal)} ({cbNextType})</span>
              </div>
            </div>
          </div>
        </div>

        {/* Form Action Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-[11px] text-slate-500 font-medium">
            {editingVoucherId ? (
              <span className="text-amber-700 font-bold flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5" />
                Original Voucher #{voucherNumber} will be retained. All affected ledgers will be recalculated.
              </span>
            ) : (
              <span>Shortcuts: Press <strong>F2</strong> to Post, <strong>Ctrl+N</strong> for new voucher.</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Separate Print Receipt & Print Payment Buttons */}
            <button
              type="button"
              onClick={() => handlePrintFromEntryBar('receipt')}
              className="px-3.5 py-2 rounded-xl border border-slate-900 bg-white hover:bg-slate-900 hover:text-white text-slate-900 font-bold flex items-center gap-1.5 cursor-pointer transition-colors shadow-2xs"
              title="Open Receipt Voucher Print Preview (80mm Thermal / A5 Paper) — does not create duplicate transactions"
            >
              <Printer className="w-3.5 h-3.5" />
              Print Receipt
            </button>

            <button
              type="button"
              onClick={() => handlePrintFromEntryBar('payment')}
              className="px-3.5 py-2 rounded-xl border border-slate-900 bg-white hover:bg-slate-900 hover:text-white text-slate-900 font-bold flex items-center gap-1.5 cursor-pointer transition-colors shadow-2xs"
              title="Open Payment Voucher Print Preview (80mm Thermal / A5 Paper) — does not create duplicate transactions"
            >
              <Printer className="w-3.5 h-3.5" />
              Print Payment
            </button>

            <button
              type="button"
              onClick={handleResetForm}
              className="px-4 py-2 rounded-xl border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {editingVoucherId ? 'Cancel Edit' : 'Clear Form (Ctrl+N)'}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveVoucher}
              className={`px-6 py-2 rounded-xl text-white font-black flex items-center gap-2 cursor-pointer shadow-md transition-all active:scale-[0.98] ${
                saving
                  ? 'bg-slate-400 cursor-not-allowed'
                  : editingVoucherId
                  ? 'bg-amber-600 hover:bg-amber-500 shadow-amber-900/20'
                  : 'bg-emerald-600 hover:bg-emerald-500 shadow-emerald-900/20'
              }`}
            >
              <Save className="w-4 h-4" />
              {saving
                ? 'Saving Voucher...'
                : editingVoucherId
                ? `Update Voucher #${voucherNumber} (F2)`
                : `Post Voucher #${voucherNumber} (F2)`}
            </button>
          </div>
        </div>
      </div>

      {/* ================= 3. MULTI-TAB REGISTER & REPORTS ================= */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden text-xs">
        {/* Navigation Tabs Header */}
        <div className="flex items-center gap-1 p-2 bg-slate-50 border-b border-slate-200 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveTab('register')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'register' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <Receipt className="w-3.5 h-3.5" />
            Cash Book Day Book ({totalVouchers})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('daily_summary')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'daily_summary' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <Calendar className="w-3.5 h-3.5 text-emerald-500" />
            Daily Balances & Reconciliation
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('who_paid')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'who_paid' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <TrendingUp className="w-3.5 h-3.5 text-emerald-600" />
            Who Paid Us? ({breakdownData?.whoPaidUs?.length || 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('whom_paid')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'whom_paid' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <TrendingDown className="w-3.5 h-3.5 text-rose-600" />
            Whom Did We Pay? ({breakdownData?.whomDidWePay?.length || 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('inflows_outflows')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'inflows_outflows' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <DollarSign className="w-3.5 h-3.5 text-blue-500" />
            Inflows & Outflows
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('bank_contra')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'bank_contra' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <ArrowRightLeft className="w-3.5 h-3.5 text-purple-600" />
            Bank Deposits & Withdrawals ({breakdownData?.bankContra?.length || 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('account_balances')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'account_balances' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <Building2 className="w-3.5 h-3.5 text-teal-600" />
            Cash & Bank Balances
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('audit_trail')}
            className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              activeTab === 'audit_trail' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200'
            }`}
          >
            <History className="w-3.5 h-3.5 text-amber-500" />
            Audit Trail ({auditLogs.length})
          </button>
        </div>

        {/* Tab 1: Cash Book Day Book / Register */}
        {activeTab === 'register' && (
          <div className="p-4 space-y-3">
            {/* Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                  <input
                    type="text"
                    value={filterSearch}
                    onChange={(e) => {
                      setRegisterPage(1);
                      setFilterSearch(e.target.value);
                    }}
                    placeholder="Search Voucher #, Account, Narration..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 font-medium"
                  />
                </div>

                <select
                  value={filterType}
                  onChange={(e) => {
                    setRegisterPage(1);
                    setFilterType(e.target.value);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-semibold"
                >
                  <option value="all">All Types</option>
                  <option value="Receipt">Receipts</option>
                  <option value="Payment">Payments</option>
                  <option value="Expense">Expenses</option>
                  <option value="Contra">Contra Transfers</option>
                  <option value="Capital">Capital</option>
                </select>

                <select
                  value={filterAccount}
                  onChange={(e) => {
                    setRegisterPage(1);
                    setFilterAccount(e.target.value);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-semibold max-w-[200px]"
                >
                  <option value="all">All Accounts</option>
                  {(accountsData?.allAccounts || []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.account_name} ({a.account_code})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2">
                {activePartyForLedger && (
                  <button
                    type="button"
                    onClick={() =>
                      handleOpenPartyLedger(
                        activePartyForLedger.id,
                        activePartyForLedger.partyType === 'customer' ? 'Customer' : 'Supplier'
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs transition-colors"
                    title={`Open complete ${activePartyForLedger.partyType === 'customer' ? 'Customer' : 'Supplier'} Ledger for ${activePartyForLedger.name}`}
                  >
                    <BookOpen className="w-3.5 h-3.5" />
                    Open Ledger ({activePartyForLedger.name})
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleExportExcel}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export Excel
                </button>
              </div>
            </div>

            {/* Vouchers Table */}
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px] tracking-wider">
                  <tr>
                    <th className="px-3 py-2.5">Voucher #</th>
                    <th className="px-3 py-2.5">Date</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5">Account Name</th>
                    <th className="px-3 py-2.5">Cash / Bank Account</th>
                    <th className="px-3 py-2.5">Narration / Details</th>
                    <th className="px-3 py-2.5 text-right text-emerald-300">Receipt (Dr)</th>
                    <th className="px-3 py-2.5 text-right text-rose-300">Payment (Cr)</th>
                    <th className="px-3 py-2.5 text-center">Status</th>
                    <th className="px-3 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={10} className="p-8 text-center text-slate-400">
                        Loading Cash Book vouchers...
                      </td>
                    </tr>
                  ) : vouchers.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="p-8 text-center text-slate-400">
                        No cash book vouchers found matching your filters.
                      </td>
                    </tr>
                  ) : (
                    vouchers.map((v) => {
                      let badgeColor = 'bg-slate-100 text-slate-800 border-slate-200';
                      if (v.transaction_type === 'Receipt') badgeColor = 'bg-emerald-100 text-emerald-800 border-emerald-200';
                      if (v.transaction_type === 'Payment') badgeColor = 'bg-rose-100 text-rose-800 border-rose-200';
                      if (v.transaction_type === 'Expense') badgeColor = 'bg-amber-100 text-amber-800 border-amber-200';
                      if (v.transaction_type === 'Contra') badgeColor = 'bg-purple-100 text-purple-800 border-purple-200';
                      if (v.transaction_type === 'Capital') badgeColor = 'bg-blue-100 text-blue-800 border-blue-200';

                      const rowAcc = (accountsData?.allAccounts || []).find(
                        (a) => a.id === v.head_account_id
                      );
                      const rowPartyType = resolvePartyLedgerType(
                        v.head_group || rowAcc?.account_group,
                        v.transaction_type,
                        v.category
                      );
                      const isRowSelected = v.id === selectedRegisterVoucherId;

                      return (
                        <tr
                          key={v.id}
                          onClick={() => setSelectedRegisterVoucherId(v.id)}
                          className={`border-b border-slate-100 hover:bg-slate-50 transition-colors cursor-pointer ${
                            v.id === editingVoucherId
                              ? 'bg-amber-50/70 font-semibold'
                              : isRowSelected
                              ? 'bg-indigo-50/70 ring-1 ring-inset ring-indigo-200'
                              : ''
                          }`}
                        >
                          <td className="px-3 py-2 font-mono font-black text-slate-900">
                            #{v.voucher_number}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700">{formatAppDate(v.voucher_date)}</td>
                          <td className="px-3 py-2">
                            <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase border ${badgeColor}`}>
                              {v.transaction_type}
                            </span>
                          </td>
                          <td
                            className="px-3 py-2"
                            onDoubleClick={(e) => {
                              if (rowPartyType && v.head_account_id) {
                                e.stopPropagation();
                                handleOpenPartyLedger(
                                  v.head_account_id,
                                  v.head_group || rowAcc?.account_group,
                                  v.transaction_type,
                                  v.category
                                );
                              }
                            }}
                            title={
                              rowPartyType
                                ? 'Double-click to open Customer/Supplier Ledger'
                                : undefined
                            }
                          >
                            <div
                              className={`font-bold ${
                                rowPartyType
                                  ? 'text-slate-900 hover:text-indigo-700 hover:underline decoration-indigo-300 underline-offset-2'
                                  : 'text-slate-900'
                              }`}
                            >
                              {v.head_account_name}
                            </div>
                            <div className="text-[10px] text-slate-500 font-mono">
                              {v.head_account_code}
                              {v.head_group && ` • ${v.head_group}`}
                            </div>
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-800">
                            {v.cash_bank_account_name}
                          </td>
                          <td className="px-3 py-2 text-slate-600 max-w-xs truncate" title={v.narration}>
                            {v.narration || '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-bold text-emerald-700">
                            {v.receipt_amount > 0 ? formatPKR(v.receipt_amount) : '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-bold text-rose-700">
                            {v.payment_amount > 0 ? formatPKR(v.payment_amount) : '—'}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                v.status === 'posted'
                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                  : 'bg-rose-50 text-rose-700 border border-rose-200'
                              }`}
                            >
                              {v.status}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-right">
                            <div className="inline-flex items-center gap-1">
                              {/* View / Reopen Voucher Button */}
                              <button
                                type="button"
                                onClick={() => handleOpenViewVoucher(v.id)}
                                className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                                title="View details and journal entries"
                              >
                                <Eye className="w-3 h-3 text-slate-600" />
                                View
                              </button>

                              {v.status === 'posted' && (
                                <>
                                  {/* Edit Voucher Button */}
                                  <button
                                    type="button"
                                    onClick={() => handleLoadVoucherToEdit(v)}
                                    className="px-2 py-1 rounded bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                                    title="Edit this voucher"
                                  >
                                    <Pencil className="w-3 h-3 text-amber-600" />
                                    Edit
                                  </button>

                                  {/* Separate Print Receipt & Print Payment Buttons */}
                                  {Number(v.receipt_amount || 0) > 0 || v.transaction_type === 'Receipt' ? (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenPrintPreview(v, 'receipt')}
                                      className="px-2 py-1 rounded bg-white hover:bg-slate-900 hover:text-white text-slate-900 border border-slate-900 font-bold text-[10px] flex items-center gap-1 cursor-pointer transition-colors"
                                      title="Print Receipt Voucher (80mm Thermal / A5 Paper)"
                                    >
                                      <Printer className="w-3 h-3" />
                                      Print Receipt
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenPrintPreview(v, 'payment')}
                                      className="px-2 py-1 rounded bg-white hover:bg-slate-900 hover:text-white text-slate-900 border border-slate-900 font-bold text-[10px] flex items-center gap-1 cursor-pointer transition-colors"
                                      title="Print Payment Voucher (80mm Thermal / A5 Paper)"
                                    >
                                      <Printer className="w-3 h-3" />
                                      Print Payment
                                    </button>
                                  )}

                                  {/* WhatsApp Share (auto-detects registered number + allows manual different number) */}
                                  <button
                                    type="button"
                                    disabled={whatsAppSending}
                                    onClick={() => void handleOpenWhatsApp(v, false)}
                                    className="px-1.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10px] cursor-pointer disabled:opacity-50"
                                    title={
                                      normalizeWhatsAppNumber(resolveVoucherPartyPhone(v))
                                        ? `Send on WhatsApp (${resolveVoucherPartyPhone(v)})`
                                        : 'Send on WhatsApp'
                                    }
                                  >
                                    <Share2 className="w-3 h-3" />
                                  </button>
                                  {normalizeWhatsAppNumber(resolveVoucherPartyPhone(v)) && (
                                    <button
                                      type="button"
                                      disabled={whatsAppSending}
                                      onClick={() => void handleOpenWhatsApp(v, true)}
                                      className="p-1 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 font-bold text-[10px] cursor-pointer disabled:opacity-50"
                                      title={`Use a different WhatsApp number (Registered: ${resolveVoucherPartyPhone(v)})`}
                                    >
                                      <Phone className="w-3 h-3" />
                                    </button>
                                  )}

                                  {/* Admin-Only Delete Button */}
                                  {isAdmin && (
                                    <button
                                      type="button"
                                      onClick={() => setDeleteModalVoucher(v)}
                                      className="p-1 rounded bg-rose-50 text-rose-600 hover:bg-rose-100 border border-rose-200 cursor-pointer"
                                      title="Admin: Delete voucher and reverse accounting"
                                    >
                                      <Trash2 className="w-3 h-3 text-rose-600" />
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="px-2 py-2 flex items-center justify-between text-xs text-slate-500">
              <span>
                Showing Page <strong>{registerPage}</strong> of <strong>{totalPages}</strong> ({totalVouchers} records)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={registerPage <= 1}
                  onClick={() => setRegisterPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 rounded border border-slate-300 bg-white disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  Prev
                </button>
                <button
                  type="button"
                  disabled={registerPage >= totalPages}
                  onClick={() => setRegisterPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2.5 py-1 rounded border border-slate-300 bg-white disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                >
                  Next
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Daily Balances & Reconciliation */}
        {activeTab === 'daily_summary' && (
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-900 text-sm">
                  Daily Chronological Cash & Bank Balances
                </h3>
                <p className="text-slate-500 text-[11px]">
                  Continuous running balance formula: Next day Opening Balance = Previous day Closing Balance
                </p>
              </div>
            </div>

            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2.5">Date</th>
                    <th className="px-3 py-2.5 text-right">Opening Cash (B/F)</th>
                    <th className="px-3 py-2.5 text-right text-emerald-300">Cash Receipts</th>
                    <th className="px-3 py-2.5 text-right text-rose-300">Cash Payments</th>
                    <th className="px-3 py-2.5 text-right text-teal-300 font-black">Closing Cash (C/F)</th>
                    <th className="px-3 py-2.5 text-right">Opening Bank (B/F)</th>
                    <th className="px-3 py-2.5 text-right text-sky-300">Bank In</th>
                    <th className="px-3 py-2.5 text-right text-amber-300">Bank Out</th>
                    <th className="px-3 py-2.5 text-right text-blue-300 font-black">Closing Bank (C/F)</th>
                    <th className="px-3 py-2.5 text-center">Vouchers</th>
                  </tr>
                </thead>
                <tbody>
                  {(summaryData?.dailyRegister || []).map((row, idx) => (
                    <tr
                      key={row.date}
                      className={`border-b border-slate-100 ${
                        idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'
                      }`}
                    >
                      <td className="px-3 py-2 font-mono font-bold text-slate-900">{formatAppDate(row.date)}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatPKR(row.openingCash)}</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-emerald-700">
                        {formatPKR(row.cashIn)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-rose-700">
                        {formatPKR(row.cashOut)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-black text-teal-800 bg-teal-50/30">
                        {formatPKR(row.closingCash)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono">{formatPKR(row.openingBank)}</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-sky-700">
                        {formatPKR(row.bankIn)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-amber-700">
                        {formatPKR(row.bankOut)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-black text-blue-900 bg-blue-50/30">
                        {formatPKR(row.closingBank)}
                      </td>
                      <td className="px-3 py-2 text-center font-mono font-bold">{row.voucherCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 3: Who Paid Us? */}
        {activeTab === 'who_paid' && (
          <div className="p-4 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Customer Receipts & Revenue Inflows</h3>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Voucher #</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Payer / Customer</th>
                    <th className="px-3 py-2">Contact / Phone</th>
                    <th className="px-3 py-2">Payment Account</th>
                    <th className="px-3 py-2 text-right">Amount (PKR)</th>
                    <th className="px-3 py-2">Narration</th>
                    <th className="px-3 py-2 text-right">Print</th>
                  </tr>
                </thead>
                <tbody>
                  {(breakdownData?.whoPaidUs || []).length === 0 ? (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-slate-400">
                        No customer receipts in this date range.
                      </td>
                    </tr>
                  ) : (
                    breakdownData?.whoPaidUs.map((r) => (
                      <tr key={r.id} className="border-b border-slate-100 hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono font-bold text-slate-900">#{r.voucher_number}</td>
                        <td className="px-3 py-2 font-mono">{formatAppDate(r.voucher_date)}</td>
                        <td
                          className="px-3 py-2 font-bold text-slate-900"
                          onDoubleClick={() => {
                            const partyType = resolvePartyLedgerType(r.account_group, 'Receipt', 'customer_receipt');
                            if (partyType && r.head_account_id) {
                              handleOpenPartyLedger(r.head_account_id, r.account_group, 'Receipt', 'customer_receipt');
                            }
                          }}
                          title={
                            resolvePartyLedgerType(r.account_group, 'Receipt', 'customer_receipt') &&
                            r.head_account_id
                              ? 'Double-click to open Customer Ledger'
                              : undefined
                          }
                        >
                          <span
                            className={
                              resolvePartyLedgerType(r.account_group, 'Receipt', 'customer_receipt') &&
                              r.head_account_id
                                ? 'cursor-pointer hover:text-indigo-700 hover:underline decoration-indigo-300 underline-offset-2'
                                : ''
                            }
                          >
                            {r.payer_name}
                          </span>
                          <span className="ml-1 text-[10px] text-slate-500 font-normal">({r.payer_code})</span>
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-600">{r.phone || '—'}</td>
                        <td className="px-3 py-2 font-semibold text-slate-800">{r.payment_account}</td>
                        <td className="px-3 py-2 text-right font-mono font-black text-emerald-700">
                          {formatPKR(r.amount)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">{r.narration}</td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              handleOpenPrintPreview(
                                {
                                  id: r.id,
                                  voucher_number: r.voucher_number,
                                  voucher_date: r.voucher_date,
                                  transaction_type: 'Receipt',
                                  head_account_name: r.payer_name,
                                  head_account_code: r.payer_code,
                                  cash_bank_account_name: r.payment_account,
                                  receipt_amount: r.amount,
                                  net_amount: r.amount,
                                  narration: r.narration,
                                  reference_number: r.reference_number,
                                },
                                'receipt'
                              )
                            }
                            className="px-2 py-1 rounded bg-white hover:bg-slate-900 hover:text-white text-slate-900 border border-slate-900 font-bold text-[10px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Printer className="w-3 h-3" />
                            Print Receipt
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 4: Whom Did We Pay? */}
        {activeTab === 'whom_paid' && (
          <div className="p-4 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Supplier Payments & Expense Disbursements</h3>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Voucher #</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Payee / Account</th>
                    <th className="px-3 py-2">Category</th>
                    <th className="px-3 py-2">Paid From</th>
                    <th className="px-3 py-2 text-right">Amount (PKR)</th>
                    <th className="px-3 py-2">Narration</th>
                    <th className="px-3 py-2 text-right">Print</th>
                  </tr>
                </thead>
                <tbody>
                  {(breakdownData?.whomDidWePay || []).length === 0 ? (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-slate-400">
                        No payments recorded in this date range.
                      </td>
                    </tr>
                  ) : (
                    breakdownData?.whomDidWePay.map((r) => (
                      <tr key={r.id} className="border-b border-slate-100 hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono font-bold text-slate-900">#{r.voucher_number}</td>
                        <td className="px-3 py-2 font-mono">{formatAppDate(r.voucher_date)}</td>
                        <td
                          className="px-3 py-2 font-bold text-slate-900"
                          onDoubleClick={() => {
                            const partyType = resolvePartyLedgerType(r.account_group, 'Payment', r.category);
                            if (partyType && r.head_account_id) {
                              handleOpenPartyLedger(r.head_account_id, r.account_group, 'Payment', r.category);
                            }
                          }}
                          title={
                            resolvePartyLedgerType(r.account_group, 'Payment', r.category) &&
                            r.head_account_id
                              ? 'Double-click to open Supplier Ledger'
                              : undefined
                          }
                        >
                          <span
                            className={
                              resolvePartyLedgerType(r.account_group, 'Payment', r.category) &&
                              r.head_account_id
                                ? 'cursor-pointer hover:text-indigo-700 hover:underline decoration-indigo-300 underline-offset-2'
                                : ''
                            }
                          >
                            {r.payee_name}
                          </span>
                          <span className="ml-1 text-[10px] text-slate-500 font-normal">({r.payee_code})</span>
                        </td>
                        <td className="px-3 py-2">
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-bold uppercase text-[9px]">
                            {r.category.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-800">{r.payment_account}</td>
                        <td className="px-3 py-2 text-right font-mono font-black text-rose-700">
                          {formatPKR(r.amount)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">{r.narration}</td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              handleOpenPrintPreview(
                                {
                                  id: r.id,
                                  voucher_number: r.voucher_number,
                                  voucher_date: r.voucher_date,
                                  transaction_type: 'Payment',
                                  head_account_name: r.payee_name,
                                  head_account_code: r.payee_code,
                                  cash_bank_account_name: r.payment_account,
                                  payment_amount: r.amount,
                                  net_amount: r.amount,
                                  narration: r.narration,
                                  reference_number: r.reference_number,
                                },
                                'payment'
                              )
                            }
                            className="px-2 py-1 rounded bg-white hover:bg-slate-900 hover:text-white text-slate-900 border border-slate-900 font-bold text-[10px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Printer className="w-3 h-3" />
                            Print Payment
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 5: Inflows & Outflows */}
        {activeTab === 'inflows_outflows' && (
          <div className="p-4 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <h4 className="font-bold text-emerald-800 text-xs uppercase flex items-center gap-1.5">
                  <TrendingUp className="w-4 h-4 text-emerald-600" />
                  Where Did Money Come From? (Inflows)
                </h4>
                <div className="border border-emerald-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-emerald-900 text-white">
                      <tr>
                        <th className="p-2.5">Category</th>
                        <th className="p-2.5 text-center">Vouchers</th>
                        <th className="p-2.5 text-right">Total Amount (PKR)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(breakdownData?.moneyFromCategories || []).length === 0 ? (
                        <tr>
                          <td colSpan={3} className="p-4 text-center text-slate-400">
                            No inflow records in period.
                          </td>
                        </tr>
                      ) : (
                        breakdownData?.moneyFromCategories.map((c) => (
                          <tr key={c.category_label} className="border-b border-emerald-100">
                            <td className="p-2.5 font-bold text-slate-900">{c.category_label}</td>
                            <td className="p-2.5 text-center font-mono font-bold text-slate-600">
                              {c.voucher_count}
                            </td>
                            <td className="p-2.5 text-right font-mono font-black text-emerald-700">
                              {formatPKR(c.total_amount)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="space-y-2">
                <h4 className="font-bold text-rose-800 text-xs uppercase flex items-center gap-1.5">
                  <TrendingDown className="w-4 h-4 text-rose-600" />
                  Where Was Money Spent? (Outflows)
                </h4>
                <div className="border border-rose-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-rose-900 text-white">
                      <tr>
                        <th className="p-2.5">Category</th>
                        <th className="p-2.5 text-center">Vouchers</th>
                        <th className="p-2.5 text-right">Total Amount (PKR)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(breakdownData?.moneySpentCategories || []).length === 0 ? (
                        <tr>
                          <td colSpan={3} className="p-4 text-center text-slate-400">
                            No outflow records in period.
                          </td>
                        </tr>
                      ) : (
                        breakdownData?.moneySpentCategories.map((c) => (
                          <tr key={c.category_label} className="border-b border-rose-100">
                            <td className="p-2.5 font-bold text-slate-900">{c.category_label}</td>
                            <td className="p-2.5 text-center font-mono font-bold text-slate-600">
                              {c.voucher_count}
                            </td>
                            <td className="p-2.5 text-right font-mono font-black text-rose-700">
                              {formatPKR(c.total_amount)}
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
        )}

        {/* Tab 6: Bank Contra Transfers */}
        {activeTab === 'bank_contra' && (
          <div className="p-4 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">
              Bank Deposits & Withdrawals (Internal Transfers)
            </h3>
            <p className="text-[11px] text-slate-500">
              Contra transactions move funds between Cash in Hand and Banks or between Bank accounts without affecting store income or expenses.
            </p>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-purple-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">Voucher #</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Contra Type</th>
                    <th className="px-3 py-2">From Account</th>
                    <th className="px-3 py-2">To Account</th>
                    <th className="px-3 py-2 text-right">Transfer Amount (PKR)</th>
                    <th className="px-3 py-2">Narration</th>
                  </tr>
                </thead>
                <tbody>
                  {(breakdownData?.bankContra || []).length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-6 text-center text-slate-400">
                        No contra transfers in this period.
                      </td>
                    </tr>
                  ) : (
                    breakdownData?.bankContra.map((b) => (
                      <tr key={b.id} className="border-b border-purple-100 hover:bg-purple-50/50">
                        <td className="px-3 py-2 font-mono font-bold text-slate-900">#{b.voucher_number}</td>
                        <td className="px-3 py-2 font-mono">{formatAppDate(b.voucher_date)}</td>
                        <td className="px-3 py-2">
                          <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-800 font-bold text-[9px] uppercase">
                            {b.category.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-bold text-slate-800">{(b as any).source_account_name || b.cash_bank_account_name}</td>
                        <td className="px-3 py-2 font-bold text-slate-800">{(b as any).bank_or_dest_name || b.head_account_name}</td>
                        <td className="px-3 py-2 text-right font-mono font-black text-purple-900">
                          {formatPKR(b.net_amount)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">{b.narration}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 7: Cash & Bank Balances */}
        {activeTab === 'account_balances' && (
          <div className="p-4 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Real-time Cash Drawer & Bank Balances</h3>
            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2.5">Account Code</th>
                    <th className="px-3 py-2.5">Account Name</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5 text-right">Opening Balance</th>
                    <th className="px-3 py-2.5 text-right text-emerald-300">Total Debit (Dr)</th>
                    <th className="px-3 py-2.5 text-right text-rose-300">Total Credit (Cr)</th>
                    <th className="px-3 py-2.5 text-right text-teal-300 font-black">Current Balance (PKR)</th>
                    <th className="px-3 py-2.5 text-center">Balance Type</th>
                  </tr>
                </thead>
                <tbody>
                  {(breakdownData?.cashAndBankAccounts || []).map((acc) => (
                    <tr key={acc.id} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono font-bold text-slate-700">{acc.account_code}</td>
                      <td className="px-3 py-2 font-bold text-slate-900 flex items-center gap-1.5">
                        {acc.account_group === 'Cash in Hand' ? '💵' : '🏦'} {acc.account_name}
                      </td>
                      <td className="px-3 py-2 font-semibold text-slate-600">{acc.account_group}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatPKR(acc.opening_balance)}</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-emerald-700">
                        {formatPKR(acc.total_debit)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-rose-700">
                        {formatPKR(acc.total_credit)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-black text-teal-900 bg-teal-50/20">
                        {formatPKR(acc.current_balance)}
                      </td>
                      <td className="px-3 py-2 text-center uppercase font-bold text-[10px] text-slate-600">
                        {acc.current_balance_type}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tab 8: Audit Trail */}
        {activeTab === 'audit_trail' && (
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-900 text-sm flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4 text-amber-600" />
                  Cash Book Transaction Audit Trail & History
                </h3>
                <p className="text-[11px] text-slate-500">
                  Immutable record of every Cash Book Voucher creation, modification, and Admin deletion with timestamps and user attribution.
                </p>
              </div>
              <button
                type="button"
                onClick={fetchAuditLogs}
                className="px-3 py-1 rounded-lg border border-slate-300 hover:bg-slate-100 font-bold text-slate-700 text-[11px] cursor-pointer"
              >
                Refresh Log
              </button>
            </div>

            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-slate-900 text-white uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2">ID</th>
                    <th className="px-3 py-2">Date & Time</th>
                    <th className="px-3 py-2">Voucher #</th>
                    <th className="px-3 py-2">Action</th>
                    <th className="px-3 py-2">Performed By</th>
                    <th className="px-3 py-2">Role</th>
                    <th className="px-3 py-2">Details</th>
                    <th className="px-3 py-2 text-center">Snapshot</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLogs.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-slate-400">
                        No audit records found yet.
                      </td>
                    </tr>
                  ) : (
                    auditLogs.map((log) => {
                      let actionColor = 'bg-slate-100 text-slate-800';
                      if (log.action === 'CREATED') actionColor = 'bg-emerald-100 text-emerald-800';
                      if (log.action === 'UPDATED') actionColor = 'bg-amber-100 text-amber-800';
                      if (log.action === 'DELETED') actionColor = 'bg-rose-100 text-rose-800 font-black';

                      return (
                        <tr key={log.id} className="border-b border-slate-100 hover:bg-slate-50">
                          <td className="px-3 py-2 font-mono text-slate-500">#{log.id}</td>
                          <td className="px-3 py-2 font-mono text-slate-700">
                            {formatPKTDate(log.created_at)}
                          </td>
                          <td className="px-3 py-2 font-mono font-bold text-slate-900">
                            #{log.voucher_number}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`px-2 py-0.5 rounded text-[9px] font-bold uppercase ${actionColor}`}>
                              {log.action}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-bold text-slate-900">{log.performed_by}</td>
                          <td className="px-3 py-2 text-slate-600">{log.performed_by_role || 'Staff'}</td>
                          <td className="px-3 py-2 text-slate-700 max-w-sm truncate" title={log.details}>
                            {log.details}
                          </td>
                          <td className="px-3 py-2 text-center">
                            {(log.previous_values || log.new_values) && (
                              <button
                                type="button"
                                onClick={() => setSelectedAuditLogSnapshot(log)}
                                className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[10px] cursor-pointer"
                              >
                                View Diff
                              </button>
                            )}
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
      </div>
      </div>

      {/* ================= MODAL: VIEW / REOPEN SAVED VOUCHER ================= */}
      {viewVoucher && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl p-5 text-xs space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-white font-mono font-black text-sm">
                  VOUCHER #{viewVoucher.voucher.voucher_number}
                </span>
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold uppercase text-[10px]">
                  {viewVoucher.voucher.transaction_type}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setViewVoucher(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200 font-mono">
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Date</span>
                <strong className="text-slate-900">{formatAppDate(viewVoucher.voucher.voucher_date)}</strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Category</span>
                <strong className="text-slate-900">{viewVoucher.voucher.category?.replace(/_/g, ' ')}</strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Amount</span>
                <strong className="text-emerald-700 text-sm font-black">
                  {formatPKR(viewVoucher.voucher.net_amount)}
                </strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 block uppercase">Status</span>
                <strong className="text-slate-900 uppercase">{viewVoucher.voucher.status}</strong>
              </div>
            </div>

            <div className="space-y-2 border border-slate-200 p-3 rounded-xl">
              <div>
                <span className="font-bold text-slate-600">Account Name:</span>{' '}
                <span className="font-black text-slate-900">
                  {viewVoucher.voucher.head_account_name} ({viewVoucher.voucher.head_account_code})
                </span>
              </div>
              <div>
                <span className="font-bold text-slate-600">Cash / Bank Account:</span>{' '}
                <span className="font-black text-slate-900">
                  {viewVoucher.voucher.cash_bank_account_name} ({viewVoucher.voucher.cash_bank_account_code})
                </span>
              </div>
              {viewVoucher.voucher.narration && (
                <div>
                  <span className="font-bold text-slate-600">Narration:</span>{' '}
                  <span className="text-slate-800">{viewVoucher.voucher.narration}</span>
                </div>
              )}
              {viewVoucher.voucher.reference_number && (
                <div>
                  <span className="font-bold text-slate-600">Reference #:</span>{' '}
                  <span className="font-mono text-slate-800">{viewVoucher.voucher.reference_number}</span>
                </div>
              )}
            </div>

            {/* Double-Entry Journal Lines Breakdown */}
            {viewVoucher.journalLines && viewVoucher.journalLines.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="font-bold text-slate-900 text-xs uppercase flex items-center justify-between">
                  <span>Balanced Double-Entry Journal Postings</span>
                  <span className="text-[10px] text-emerald-700 font-mono font-bold">Total Balanced</span>
                </h4>
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-slate-900 text-white">
                      <tr>
                        <th className="p-2">Account</th>
                        <th className="p-2 text-right">Debit (PKR)</th>
                        <th className="p-2 text-right">Credit (PKR)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {viewVoucher.journalLines.map((jl: any) => (
                        <tr key={jl.id} className="border-b border-slate-100">
                          <td className="p-2 font-bold text-slate-800">
                            {jl.account_name} ({jl.account_code})
                          </td>
                          <td className="p-2 text-right font-mono font-bold text-emerald-700">
                            {jl.debit_amount > 0 ? formatPKR(jl.debit_amount) : '—'}
                          </td>
                          <td className="p-2 text-right font-mono font-bold text-rose-700">
                            {jl.credit_amount > 0 ? formatPKR(jl.credit_amount) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleLoadVoucherToEdit(viewVoucher.voucher)}
                  className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  Edit This Voucher
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenPrintPreview(viewVoucher.voucher, 'receipt')}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print Receipt
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenPrintPreview(viewVoucher.voucher, 'payment')}
                  className="px-3 py-1.5 rounded-lg border border-slate-900 bg-white hover:bg-slate-100 text-slate-900 font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print Payment
                </button>
                <button
                  type="button"
                  disabled={whatsAppSending}
                  onClick={() => void handleOpenWhatsApp(viewVoucher.voucher, false)}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  WhatsApp
                </button>
                {normalizeWhatsAppNumber(resolveVoucherPartyPhone(viewVoucher.voucher)) && (
                  <button
                    type="button"
                    disabled={whatsAppSending}
                    onClick={() => void handleOpenWhatsApp(viewVoucher.voucher, true)}
                    className="px-2 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title={`Send to a different WhatsApp number (Registered: ${resolveVoucherPartyPhone(viewVoucher.voucher)})`}
                  >
                    <Phone className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setViewVoucher(null)}
                className="px-4 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: ADMIN CONFIRM DELETE VOUCHER ================= */}
      {deleteModalVoucher && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-rose-300 shadow-2xl w-full max-w-md p-5 text-xs space-y-4 animate-in fade-in zoom-in-95">
            <div className="flex items-center justify-between border-b border-rose-100 pb-3">
              <div className="flex items-center gap-2 text-rose-700 font-black text-sm">
                <ShieldAlert className="w-5 h-5 text-rose-600" />
                Confirm Admin Deletion
              </div>
              <button
                type="button"
                onClick={() => setDeleteModalVoucher(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 space-y-2">
              <p className="font-bold text-xs">
                Are you sure you want to delete Voucher #{deleteModalVoucher.voucher_number}?
              </p>
              <div className="font-mono text-[11px] space-y-1 text-rose-800">
                <div>• Date: <strong>{formatAppDate(deleteModalVoucher.voucher_date)}</strong></div>
                <div>• Type: <strong>{deleteModalVoucher.transaction_type}</strong></div>
                <div>• Account: <strong>{deleteModalVoucher.head_account_name}</strong></div>
                <div>• Amount: <strong>{formatPKR(deleteModalVoucher.net_amount)}</strong></div>
              </div>
              <p className="text-[11px] text-rose-700 font-medium">
                This will reverse all double-entry ledger postings in the General Ledger and log this deletion in the audit trail. Voucher #{deleteModalVoucher.voucher_number} will never be reused in sequence.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setDeleteModalVoucher(null)}
                className="px-4 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-100 font-bold text-slate-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmDeleteVoucher}
                className="px-5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-black flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {isDeleting ? 'Deleting...' : 'Yes, Delete & Reverse'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: AUDIT LOG DIFF SNAPSHOT ================= */}
      {selectedAuditLogSnapshot && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-xl p-5 text-xs space-y-3 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <h3 className="font-bold text-slate-900 text-sm flex items-center gap-1.5">
                <History className="w-4 h-4 text-amber-500" />
                Audit Snapshot — Voucher #{selectedAuditLogSnapshot.voucher_number} ({selectedAuditLogSnapshot.action})
              </h3>
              <button
                type="button"
                onClick={() => setSelectedAuditLogSnapshot(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-[11px] text-slate-500">
              Performed by <strong>{selectedAuditLogSnapshot.performed_by}</strong> ({selectedAuditLogSnapshot.performed_by_role}) on {formatPKTDate(selectedAuditLogSnapshot.created_at)}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {selectedAuditLogSnapshot.previous_values && (
                <div>
                  <div className="font-bold text-rose-700 mb-1">Previous Values:</div>
                  <pre className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[10px] font-mono overflow-x-auto whitespace-pre-wrap max-h-60">
                    {JSON.stringify(JSON.parse(selectedAuditLogSnapshot.previous_values), null, 2)}
                  </pre>
                </div>
              )}
              {selectedAuditLogSnapshot.new_values && (
                <div>
                  <div className="font-bold text-emerald-700 mb-1">New Values:</div>
                  <pre className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[10px] font-mono overflow-x-auto whitespace-pre-wrap max-h-60">
                    {JSON.stringify(JSON.parse(selectedAuditLogSnapshot.new_values), null, 2)}
                  </pre>
                </div>
              )}
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setSelectedAuditLogSnapshot(null)}
                className="px-4 py-1.5 rounded-lg bg-slate-900 text-white font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: WHATSAPP SHARE ================= */}
      {whatsAppModalVoucher && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 print:hidden"
          onClick={() => setWhatsAppModalVoucher(null)}
        >
          <form
            onSubmit={handleSendWhatsApp}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-sm p-5 text-xs space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-bold text-slate-900 text-sm flex items-center gap-1.5">
                <Share2 className="w-4 h-4 text-emerald-600" />
                {normalizeWhatsAppNumber(whatsAppRegisteredPhone)
                  ? 'Send to Different WhatsApp Number'
                  : 'Enter WhatsApp Mobile Number'}
              </h3>
              <button
                type="button"
                onClick={() => setWhatsAppModalVoucher(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {normalizeWhatsAppNumber(whatsAppRegisteredPhone) ? (
              <div className="p-2 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 text-[11px]">
                Registered number:{' '}
                <strong className="font-mono text-slate-900">{whatsAppRegisteredPhone}</strong> (will
                remain unchanged)
              </div>
            ) : !whatsAppPhoneError ? (
              <p className="text-[11px] text-slate-600">
                No mobile number is registered for{' '}
                <strong>{resolveVoucherPartyName(whatsAppModalVoucher)}</strong>. Enter a mobile
                number below to share this voucher PDF.
              </p>
            ) : null}

            {whatsAppPhoneError && (
              <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-[11px] font-medium">
                {whatsAppPhoneError}
              </div>
            )}

            <div>
              <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                Recipient WhatsApp Mobile Number
              </label>
              <input
                type="text"
                autoFocus
                required
                value={whatsAppPhone}
                onChange={(e) => {
                  setWhatsAppPhone(e.target.value);
                  if (whatsAppPhoneError) setWhatsAppPhoneError(null);
                }}
                placeholder="03001234567"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono text-sm"
              />
              <span className="text-[10px] text-slate-400 mt-1 block">
                Formatted: <strong className="font-mono text-slate-600">{normalizeWhatsAppNumber(whatsAppPhone) || '923xxxxxxxxx'}</strong> • Will not overwrite party record
              </span>
            </div>

            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px] font-mono text-slate-700 space-y-1">
              <div className="font-bold text-slate-900">Voucher #{whatsAppModalVoucher.voucher_number}</div>
              <div>Date: {formatAppDate(whatsAppModalVoucher.voucher_date)}</div>
              <div>Account: {whatsAppModalVoucher.head_account_name}</div>
              <div>Amount: {formatPKR(whatsAppModalVoucher.net_amount)}</div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setWhatsAppModalVoucher(null)}
                className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={whatsAppSending}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
              >
                <Share2 className="w-3.5 h-3.5" />
                {whatsAppSending ? 'Sending...' : 'Send'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ================= RECEIPT & PAYMENT VOUCHER PRINT PREVIEW MODAL + PRINTABLE DOCUMENT ================= */}
      {printVoucher && (() => {
        const isReceiptDoc = printDocType === 'receipt';
        const vNo = String(printVoucher.voucher_number || voucherNumber || '001');
        const vDateFormatted = formatAppDate(printVoucher.voucher_date || voucherDate);
        const partyName =
          printVoucher.head_account_name ||
          printVoucher.head_name ||
          printVoucher.payer_name ||
          printVoucher.payee_name ||
          selectedHeadAccount?.account_name ||
          '—';
        const matchedAccount = (accountsData?.allAccounts || []).find(
          (a) =>
            (printVoucher.head_account_id && Number(a.id) === Number(printVoucher.head_account_id)) ||
            (printVoucher.head_account_code &&
              String(a.account_code).toLowerCase() === String(printVoucher.head_account_code).toLowerCase()) ||
            String(a.account_name).toLowerCase() === String(partyName).toLowerCase()
        );
        const accountNo =
          printVoucher.head_account_code ||
          printVoucher.head_code ||
          printVoucher.payer_code ||
          printVoucher.payee_code ||
          matchedAccount?.account_code ||
          '—';

        const rawReceiptAmt = Number(printVoucher.receipt_amount || 0);
        const rawPaymentAmt = Number(printVoucher.payment_amount || 0);
        const rawNetAmt = Number(printVoucher.net_amount || printVoucher.amount || 0);
        const activeAmount = isReceiptDoc
          ? rawReceiptAmt > 0
            ? rawReceiptAmt
            : rawNetAmt
          : rawPaymentAmt > 0
          ? rawPaymentAmt
          : rawNetAmt;

        const amountWords = formatAmountInWordsPKR(activeAmount);

        const cbName =
          printVoucher.cash_bank_account_name ||
          printVoucher.cb_name ||
          printVoucher.payment_account ||
          selectedCashBankAccount?.account_name ||
          'Cash in Hand';
        const cbGroup =
          printVoucher.cb_group ||
          (cbName.toLowerCase().includes('bank') ? 'Bank' : 'Cash in Hand');
        const isBankMode = cbGroup === 'Bank' || cbName.toLowerCase().includes('bank');
        const paymentModeDisplay =
          printVoucher.payment_mode_label ||
          (isBankMode
            ? printVoucher.reference_number
              ? `Bank (${cbName} • Ref: ${printVoucher.reference_number})`
              : `Bank (${cbName})`
            : `Cash (${cbName})`);

        // Resolve Previous Balance & Current Balance accurately
        let prevBal = 0;
        let prevBalType: 'Debit' | 'Credit' = 'Debit';
        let currBal = 0;
        let currBalType: 'Debit' | 'Credit' = 'Debit';

        if (
          printVoucher.head_previous_balance !== undefined &&
          printVoucher.head_current_balance !== undefined
        ) {
          prevBal = Number(printVoucher.head_previous_balance || 0);
          prevBalType = printVoucher.head_previous_balance_type === 'Credit' ? 'Credit' : 'Debit';
          currBal = Number(printVoucher.head_current_balance || 0);
          currBalType = printVoucher.head_current_balance_type === 'Credit' ? 'Credit' : 'Debit';
        } else {
          const accBal = Number(matchedAccount?.current_balance || 0);
          const accType: 'Debit' | 'Credit' =
            matchedAccount?.current_balance_type === 'Credit' ? 'Credit' : 'Debit';
          const accSigned = accType === 'Credit' ? -accBal : accBal;
          const deltaSigned = isReceiptDoc ? -activeAmount : activeAmount;

          if (printVoucher.is_live_form_preview) {
            const pSigned = accSigned;
            const cSigned = pSigned + deltaSigned;
            prevBal = Math.abs(pSigned);
            prevBalType = pSigned > 0 ? 'Debit' : pSigned < 0 ? 'Credit' : accType;
            currBal = Math.abs(cSigned);
            currBalType = cSigned > 0 ? 'Debit' : cSigned < 0 ? 'Credit' : prevBalType;
          } else {
            const cSigned = accSigned;
            const pSigned = cSigned - deltaSigned;
            prevBal = Math.abs(pSigned);
            prevBalType = pSigned > 0 ? 'Debit' : pSigned < 0 ? 'Credit' : accType;
            currBal = Math.abs(cSigned);
            currBalType = cSigned > 0 ? 'Debit' : cSigned < 0 ? 'Credit' : prevBalType;
          }
        }

        const remarksText =
          [
            printVoucher.narration ? String(printVoucher.narration).trim() : '',
            printVoucher.reference_number ? `Ref / Cheque #: ${String(printVoucher.reference_number).trim()}` : '',
          ]
            .filter(Boolean)
            .join(' | ') || '—';

        const voucherElement = (
          <div
            ref={printableElementRef}
            className={
              printFormat === '80mm'
                ? 'thermal-receipt thermal-80mm bg-white text-black font-sans p-2.5 w-[80mm] max-w-[80mm] mx-auto border border-black print:border-0 print:m-0'
                : 'bg-white text-black font-sans p-5 w-[136mm] max-w-[136mm] mx-auto border-2 border-black print:shadow-none print:m-0'
            }
            style={{ color: '#000000', backgroundColor: '#ffffff' }}
          >
            {printFormat === '80mm' ? (
              /* ================= 80MM THERMAL PRINTER VOUCHER LAYOUT ================= */
              <div className="space-y-2 text-[11px] leading-snug text-black">
                {/* Store Header */}
                <div className="text-center border-b-2 border-black pb-1.5">
                  <div className="text-sm font-black uppercase tracking-tight">ABRAR MEDICAL STORE</div>
                  <div className="text-[10px] font-semibold">Wholesale & Retail Medicine Center</div>
                  <div className="mt-1.5 inline-block border-2 border-black px-2.5 py-0.5 text-xs font-black uppercase tracking-wider">
                    {isReceiptDoc ? 'RECEIPT VOUCHER' : 'PAYMENT VOUCHER'}
                  </div>
                </div>

                {/* Voucher Number & Date */}
                <div className="border-b border-dashed border-black pb-1.5 space-y-0.5 text-[11px]">
                  <div className="flex justify-between">
                    <span className="font-bold">
                      {isReceiptDoc ? 'Receipt Number:' : 'Payment Voucher #:'}
                    </span>
                    <span className="font-mono font-black">#{vNo}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="font-bold">Date:</span>
                    <span className="font-mono font-bold">{vDateFormatted}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="font-bold shrink-0">Payment Mode:</span>
                    <span className="font-bold text-right">{paymentModeDisplay}</span>
                  </div>
                </div>

                {/* Party & Account Number */}
                <div className="border-b border-dashed border-black pb-1.5 space-y-0.5 text-[11px]">
                  <div>
                    <span className="font-bold block text-[10px] uppercase">
                      {isReceiptDoc ? 'Received From (Customer / Account):' : 'Paid To (Supplier / Account):'}
                    </span>
                    <span className="font-black text-xs block">{partyName}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="font-bold">Account Number:</span>
                    <span className="font-mono font-black">{accountNo}</span>
                  </div>
                </div>

                {/* Boxed Amount & Amount in Words */}
                <div className="border-2 border-black p-1.5 space-y-1">
                  <div className="flex justify-between items-baseline">
                    <span className="font-black uppercase text-[11px]">
                      {isReceiptDoc ? 'Amount Received:' : 'Amount Paid:'}
                    </span>
                    <span className="font-mono font-black text-sm tabular-nums">
                      {formatPKR(activeAmount)}
                    </span>
                  </div>
                  <div className="border-t border-black pt-1 text-[10px]">
                    <span className="font-bold">Amount in Words: </span>
                    <span className="font-semibold italic">{amountWords}</span>
                  </div>
                </div>

                {/* Previous Balance & Current Balance */}
                <div className="border border-black p-1.5 space-y-0.5 text-[11px]">
                  <div className="flex justify-between">
                    <span className="font-bold">Previous Balance:</span>
                    <span className="font-mono font-bold tabular-nums">
                      {formatPKR(prevBal)} ({prevBalType === 'Credit' ? 'Cr' : 'Dr'})
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-dashed border-black pt-0.5">
                    <span className="font-black">Current Balance:</span>
                    <span className="font-mono font-black tabular-nums">
                      {formatPKR(currBal)} ({currBalType === 'Credit' ? 'Cr' : 'Dr'})
                    </span>
                  </div>
                </div>

                {/* Description / Remarks */}
                <div className="border-b border-dashed border-black pb-1.5 text-[10px]">
                  <span className="font-bold uppercase block">Description / Remarks:</span>
                  <span className="font-medium break-words">{remarksText}</span>
                </div>

                {/* Authorized Signature */}
                <div className="pt-7 pb-1 flex justify-between items-end gap-2 text-[10px]">
                  <div className="text-center flex-1">
                    <div className="border-t border-black pt-1 font-bold">
                      {isReceiptDoc ? 'Depositor / Payer' : 'Receiver Signature'}
                    </div>
                  </div>
                  <div className="text-center flex-1">
                    <div className="border-t border-black pt-1 font-black">
                      Authorized Signature
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              /* ================= A5 PAPER COMPACT ACCOUNTING VOUCHER LAYOUT ================= */
              <div className="space-y-3 text-xs leading-normal text-black">
                {/* Top Store & Document Header */}
                <div className="flex items-start justify-between border-b-2 border-black pb-2.5 gap-3">
                  <div>
                    <h2 className="text-lg font-black uppercase tracking-tight text-black">
                      ABRAR MEDICAL STORE
                    </h2>
                    <p className="text-[11px] font-semibold text-black">
                      Wholesale & Retail Medicine Center • Cashbook Accounting Voucher
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="border-2 border-black px-3 py-1 font-black text-xs uppercase tracking-wider inline-block">
                      {isReceiptDoc ? 'RECEIPT VOUCHER' : 'PAYMENT VOUCHER'}
                    </div>
                    <div className="text-[10px] font-bold uppercase mt-0.5">
                      {isReceiptDoc ? '(Money Received)' : '(Money Paid)'}
                    </div>
                  </div>
                </div>

                {/* 2-Column Metadata Table */}
                <table className="w-full border-collapse border border-black text-[11px]">
                  <tbody>
                    <tr>
                      <td className="border border-black px-2.5 py-1.5 font-bold w-[24%]">
                        {isReceiptDoc ? 'Receipt Number' : 'Payment Voucher Number'}
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-mono font-black text-xs w-[26%]">
                        #{vNo}
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-bold w-[20%]">
                        Date
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-mono font-bold w-[30%]">
                        {vDateFormatted}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-2.5 py-1.5 font-bold">
                        {isReceiptDoc ? 'Received From' : 'Paid To'}
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-black text-xs" colSpan={3}>
                        {partyName}
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-2.5 py-1.5 font-bold">
                        Account Number
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-mono font-black">
                        {accountNo}
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-bold">
                        Payment Mode
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-bold">
                        {paymentModeDisplay}
                      </td>
                    </tr>
                  </tbody>
                </table>

                {/* Boxed Amount & Amount in Words */}
                <div className="border-2 border-black p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between border-b border-black pb-1.5">
                    <span className="font-black uppercase text-xs tracking-wide">
                      {isReceiptDoc ? 'Amount Received:' : 'Amount Paid:'}
                    </span>
                    <span className="font-mono font-black text-base tabular-nums border border-black px-2.5 py-0.5">
                      {formatPKR(activeAmount)}
                    </span>
                  </div>
                  <div className="text-[11px] flex items-baseline gap-1.5">
                    <span className="font-bold shrink-0">Amount in Words:</span>
                    <span className="font-semibold italic">{amountWords}</span>
                  </div>
                </div>

                {/* Balance Summary & Description / Remarks Table */}
                <table className="w-full border-collapse border border-black text-[11px]">
                  <tbody>
                    <tr>
                      <td className="border border-black px-2.5 py-1.5 font-bold w-[25%]">
                        Previous Balance
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-mono font-bold tabular-nums w-[25%]">
                        {formatPKR(prevBal)} ({prevBalType === 'Credit' ? 'Cr' : 'Dr'})
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-black w-[25%]">
                        Current Balance
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-mono font-black tabular-nums w-[25%]">
                        {formatPKR(currBal)} ({currBalType === 'Credit' ? 'Cr' : 'Dr'})
                      </td>
                    </tr>
                    <tr>
                      <td className="border border-black px-2.5 py-1.5 font-bold">
                        Description / Remarks
                      </td>
                      <td className="border border-black px-2.5 py-1.5 font-medium" colSpan={3}>
                        {remarksText}
                      </td>
                    </tr>
                  </tbody>
                </table>

                {/* Signatures Footer */}
                <div className="grid grid-cols-3 gap-6 pt-8 mt-4 text-[11px]">
                  <div className="text-center">
                    <div className="border-t border-black pt-1 font-bold">
                      Prepared By ({printVoucher.created_by || user?.username || 'Admin'})
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="border-t border-black pt-1 font-bold">
                      {isReceiptDoc ? 'Payer / Customer Signature' : 'Receiver / Payee Signature'}
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="border-t-2 border-black pt-1 font-black uppercase">
                      Authorized Signature
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        );

        if (!isPrintPreviewOpen) {
          return <div style={{ display: 'none' }}>{voucherElement}</div>;
        }

        return (
          <div
            className={`print-modal-container fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto print:static print:bg-white print:p-0 print:m-0 print:overflow-visible ${
              printFormat === '80mm' ? 'print:block print:justify-start print:items-start' : ''
            }`}
          >
            <div className="bg-white rounded-2xl border border-slate-300 shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[94vh] print:shadow-none print:border-0 print:rounded-none print:max-w-none print:max-h-none print:overflow-visible">
              {/* Top Controls Toolbar (Hidden in Print Mode) */}
              <div className="no-print print:hidden bg-slate-900 text-white px-4 py-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <Printer className="w-4 h-4 text-emerald-400" />
                  <div>
                    <h3 className="text-xs font-black uppercase tracking-wide">
                      {isReceiptDoc
                        ? `Receipt Voucher Print Preview — #${vNo}`
                        : `Payment Voucher Print Preview — #${vNo}`}
                    </h3>
                    <p className="text-[10px] text-slate-400">
                      Black-and-white printer friendly • Does not create duplicate transactions
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {/* Switch between Receipt Voucher and Payment Voucher */}
                  <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPrintDocType('receipt')}
                      className={`px-2.5 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                        isReceiptDoc ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      1. Receipt Voucher
                    </button>
                    <button
                      type="button"
                      onClick={() => setPrintDocType('payment')}
                      className={`px-2.5 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                        !isReceiptDoc ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      2. Payment Voucher
                    </button>
                  </div>

                  {/* Switch between A5 Paper and 80mm Thermal Printer */}
                  <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPrintFormat('a5')}
                      className={`px-2.5 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                        printFormat === 'a5' ? 'bg-emerald-500 text-white' : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      A5 Paper
                    </button>
                    <button
                      type="button"
                      onClick={() => setPrintFormat('80mm')}
                      className={`px-2.5 py-1 rounded-md font-bold cursor-pointer transition-colors ${
                        printFormat === '80mm' ? 'bg-emerald-500 text-white' : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      80mm Thermal
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => setIsPrintPreviewOpen(false)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                    title="Close Preview"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Sub-toolbar: Reprint Saved Vouchers Selector & Direct Print Actions */}
              <div className="no-print print:hidden bg-slate-100 px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 flex-1 min-w-[240px]">
                  <span className="font-bold text-slate-700 whitespace-nowrap">Reprint Saved Voucher:</span>
                  <select
                    value={printVoucher?.id || ''}
                    onChange={(e) => {
                      const pickedId = Number(e.target.value);
                      const picked = vouchers.find((v) => v.id === pickedId);
                      if (picked) {
                        const autoType =
                          Number(picked.receipt_amount || 0) > 0 || picked.transaction_type === 'Receipt'
                            ? 'receipt'
                            : 'payment';
                        handleOpenPrintPreview(picked, autoType, printFormat);
                      }
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-semibold text-slate-900 max-w-xs truncate"
                  >
                    {printVoucher?.is_live_form_preview && (
                      <option value={0}>
                        Current Form Entry — #{vNo} ({partyName})
                      </option>
                    )}
                    {vouchers.map((v) => (
                      <option key={v.id} value={v.id}>
                        #{v.voucher_number} • {formatAppDate(v.voucher_date)} • {v.head_account_name} ({formatPKR(v.net_amount)})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={savingPdf}
                    onClick={() => void handleDownloadVoucherPdf()}
                    title={`Save PDF as: ${buildCashbookVoucherPdfFilename(vNo, partyName)}`}
                    className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {savingPdf ? 'Saving PDF...' : 'Save PDF'}
                  </button>

                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={whatsAppSending}
                      onClick={() => void handleOpenWhatsApp(printVoucher, false)}
                      title={
                        normalizeWhatsAppNumber(resolveVoucherPartyPhone(printVoucher))
                          ? `Send on WhatsApp (${resolveVoucherPartyPhone(printVoucher)})`
                          : 'Send on WhatsApp'
                      }
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
                    >
                      <Share2 className="w-3.5 h-3.5" />
                      {whatsAppSending ? 'Sending...' : 'WhatsApp'}
                    </button>
                    {normalizeWhatsAppNumber(resolveVoucherPartyPhone(printVoucher)) && (
                      <button
                        type="button"
                        disabled={whatsAppSending}
                        onClick={() => void handleOpenWhatsApp(printVoucher, true)}
                        title={`Send to a different WhatsApp number (Registered: ${resolveVoucherPartyPhone(printVoucher)})`}
                        className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 cursor-pointer disabled:opacity-50"
                      >
                        <Phone className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleExecutePrintNow(undefined, 'receipt')}
                    className={`px-3.5 py-1.5 rounded-lg font-black flex items-center gap-1.5 cursor-pointer transition-colors ${
                      isReceiptDoc
                        ? 'bg-slate-900 hover:bg-slate-800 text-white shadow-xs'
                        : 'bg-white hover:bg-slate-200 text-slate-900 border border-slate-400'
                    }`}
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Print Receipt ({printFormat.toUpperCase()})
                  </button>

                  <button
                    type="button"
                    onClick={() => handleExecutePrintNow(undefined, 'payment')}
                    className={`px-3.5 py-1.5 rounded-lg font-black flex items-center gap-1.5 cursor-pointer transition-colors ${
                      !isReceiptDoc
                        ? 'bg-slate-900 hover:bg-slate-800 text-white shadow-xs'
                        : 'bg-white hover:bg-slate-200 text-slate-900 border border-slate-400'
                    }`}
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Print Payment ({printFormat.toUpperCase()})
                  </button>
                </div>
              </div>

              {/* Document Canvas Preview Area */}
              <div
                id="ams-cashbook-print-preview-area"
                className="flex-1 overflow-y-auto p-6 bg-slate-200/70 flex justify-center items-start print:p-0 print:m-0 print:bg-white print:overflow-visible print:block"
              >
                <div className="shadow-xl bg-white print:shadow-none">{voucherElement}</div>
              </div>

              {/* Bottom Modal Bar (Hidden in Print Mode) */}
              <div className="no-print print:hidden bg-white px-4 py-3 border-t border-slate-200 flex items-center justify-between text-xs">
                <span className="text-slate-500 font-medium">
                  Format: <strong>{printFormat === '80mm' ? '80mm Thermal Printer' : 'A5 Paper (148 × 210 mm)'}</strong> • Document: <strong>{isReceiptDoc ? 'Receipt Voucher' : 'Payment Voucher'}</strong> • PDF: <strong className="font-mono text-slate-700">{buildCashbookVoucherPdfFilename(vNo, partyName)}</strong>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsPrintPreviewOpen(false)}
                    className="px-4 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold cursor-pointer"
                  >
                    Close Preview
                  </button>
                  <button
                    type="button"
                    disabled={savingPdf}
                    onClick={() => void handleDownloadVoucherPdf()}
                    className="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center gap-1.5 cursor-pointer shadow-sm disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {savingPdf ? 'Saving...' : 'Save PDF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExecutePrintNow()}
                    className="px-5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-black flex items-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    {isReceiptDoc ? 'Print Receipt Now' : 'Print Payment Now'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
