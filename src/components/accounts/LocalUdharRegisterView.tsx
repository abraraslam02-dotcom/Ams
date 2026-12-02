import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  ArrowLeft,
  Banknote,
  BookOpen,
  Building2,
  Calendar,
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  FileText,
  Filter,
  Loader2,
  Pencil,
  Phone,
  Plus,
  PlusCircle,
  Printer,
  RefreshCw,
  Search,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { api } from '../../services/api';
import {
  addDaysToIsoDate,
  formatAppDate,
  formatPKR,
  getPakistanDateISO,
  getPakistanMonthStartISO,
} from '../../utils/formatters';
import { printReportDocument } from '../../utils/printEngine';

interface LocalUdharPerson {
  id: number;
  client_tx_id?: string;
  person_name: string;
  mobile_number?: string;
  total_udhar: number;
  total_received: number;
  current_balance: number;
  status: string;
  created_at?: string;
  updated_at?: string;
}

interface LocalUdharRawTransaction {
  id: number;
  client_tx_id?: string;
  person_id: number;
  person_name?: string;
  entry_type: 'UDHAR' | 'RECEIVE' | string;
  entry_date: string;
  entry_datetime?: string;
  udhar_amount: number;
  received_amount: number;
  payment_mode?: string;
  cash_bank_account_id?: number | null;
  cash_bank_account_name?: string;
  cash_book_voucher_id?: number | null;
  cash_book_voucher_number?: string;
  remarks?: string;
}

interface LocalUdharLedgerRow {
  id: number;
  client_tx_id?: string;
  date: string;
  entry_date?: string;
  entry_type: 'UDHAR' | 'RECEIVE' | string;
  description: string;
  udhar: number;
  received: number;
  balance: number;
  payment_mode?: string;
  cash_bank_account_id?: number | null;
  cash_book_voucher_id?: number | null;
  cash_book_voucher_number?: string;
  remarks?: string;
}

interface CashBankAccount {
  id: number;
  account_code: string;
  account_name: string;
  account_group: string;
}

interface ReceivableSummary {
  monthlyCustomerReceivable: number;
  formalCustomerCount: number;
  localUdharReceivable: number;
  localUdharPersonsCount: number;
  localUdharActiveCount: number;
  grandTotalReceivable: number;
}

interface LocalUdharRegisterViewProps {
  onOpenCashBook?: () => void;
}

interface EditableTransactionTarget {
  id: number;
  client_tx_id?: string;
  person_id: number;
  person_name: string;
  entry_type: 'UDHAR' | 'RECEIVE' | string;
  date: string;
  amount: number;
  payment_mode: 'Cash' | 'Bank';
  cash_bank_account_id: string;
  cash_book_voucher_number?: string;
  remarks: string;
}

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function buildAutoSizedSheet(rows: Record<string, any>[], emptyHeaders?: string[]): XLSX.WorkSheet {
  if (rows.length === 0 && emptyHeaders && emptyHeaders.length > 0) {
    const ws = XLSX.utils.aoa_to_sheet([emptyHeaders]);
    ws['!cols'] = emptyHeaders.map((h) => ({ wch: Math.max(14, h.length + 4) }));
    return ws;
  }
  const ws = XLSX.utils.json_to_sheet(rows);
  const keys = rows.length > 0 ? Object.keys(rows[0]) : [];
  ws['!cols'] = keys.map((key) => {
    const maxLen = rows.reduce((acc, row) => {
      const val = row[key] !== null && row[key] !== undefined ? String(row[key]) : '';
      return Math.max(acc, val.length);
    }, key.length);
    return { wch: Math.min(48, Math.max(12, maxLen + 3)) };
  });
  return ws;
}

export const LocalUdharRegisterView: React.FC<LocalUdharRegisterViewProps> = ({
  onOpenCashBook,
}) => {
  const [persons, setPersons] = useState<LocalUdharPerson[]>([]);
  const [allTransactions, setAllTransactions] = useState<LocalUdharRawTransaction[]>([]);
  const [cashBankAccounts, setCashBankAccounts] = useState<CashBankAccount[]>([]);
  const [receivables, setReceivables] = useState<ReceivableSummary>({
    monthlyCustomerReceivable: 0,
    formalCustomerCount: 0,
    localUdharReceivable: 0,
    localUdharPersonsCount: 0,
    localUdharActiveCount: 0,
    grandTotalReceivable: 0,
  });

  const [viewMode, setViewMode] = useState<'register' | 'reports'>('register');
  const [loading, setLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Person Ledger Drawer / Panel State
  const [selectedPerson, setSelectedPerson] = useState<LocalUdharPerson | null>(null);
  const [ledgerRows, setLedgerRows] = useState<LocalUdharLedgerRow[]>([]);
  const [ledgerLoading, setLedgerLoading] = useState<boolean>(false);

  // Report Filters State
  const [reportType, setReportType] = useState<'person_summary' | 'daybook'>('person_summary');
  const [reportFromDate, setReportFromDate] = useState<string>(() => getPakistanMonthStartISO());
  const [reportToDate, setReportToDate] = useState<string>(() => getPakistanDateISO());
  const [reportOnlyOutstanding, setReportOnlyOutstanding] = useState<boolean>(false);
  const [reportEntryTypeFilter, setReportEntryTypeFilter] = useState<'ALL' | 'UDHAR' | 'RECEIVE'>('ALL');
  const [reportModeFilter, setReportModeFilter] = useState<'ALL' | 'Cash' | 'Bank'>('ALL');
  const [reportPersonId, setReportPersonId] = useState<string>('');
  const [reportSearch, setReportSearch] = useState<string>('');

  // Modal States
  const [activeModal, setActiveModal] = useState<
    'add_person' | 'edit_person' | 'add_udhar' | 'receive_payment' | 'edit_entry' | null
  >(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // Add / Edit Person Form
  const [editingPersonTarget, setEditingPersonTarget] = useState<LocalUdharPerson | null>(null);
  const [newPersonName, setNewPersonName] = useState<string>('');
  const [newPersonMobile, setNewPersonMobile] = useState<string>('');

  // Add Udhar / Receive Payment Form
  const [formPersonId, setFormPersonId] = useState<string>('');
  const [personFilterText, setPersonFilterText] = useState<string>('');
  const [formAmount, setFormAmount] = useState<string>('');
  const [formRemarks, setFormRemarks] = useState<string>('');
  const [formPaymentMode, setFormPaymentMode] = useState<'Cash' | 'Bank'>('Cash');
  const [formBankAccountId, setFormBankAccountId] = useState<string>('');

  // Edit Transaction Form
  const [editTarget, setEditTarget] = useState<EditableTransactionTarget | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const amountInputRef = useRef<HTMLInputElement>(null);
  const ledgerPrintRef = useRef<HTMLDivElement>(null);
  const reportPrintRef = useRef<HTMLDivElement>(null);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setNotice({ type, text });
    window.setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const loadRegister = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.getLocalUdharRegister();
        if (res?.success) {
          const loadedPersons: LocalUdharPerson[] = Array.isArray(res.persons) ? res.persons : [];
          const loadedTxs: LocalUdharRawTransaction[] = Array.isArray(res.transactions)
            ? res.transactions
            : [];
          setPersons(loadedPersons);
          setAllTransactions(loadedTxs);
          setCashBankAccounts(Array.isArray(res.cashBankAccounts) ? res.cashBankAccounts : []);
          if (res.receivables) {
            setReceivables({
              monthlyCustomerReceivable: Number(res.receivables.monthlyCustomerReceivable || 0),
              formalCustomerCount: Number(res.receivables.formalCustomerCount || 0),
              localUdharReceivable: Number(res.receivables.localUdharReceivable || 0),
              localUdharPersonsCount: Number(
                res.receivables.localUdharPersonsCount ?? loadedPersons.length
              ),
              localUdharActiveCount: Number(res.receivables.localUdharActiveCount || 0),
              grandTotalReceivable: Number(res.receivables.grandTotalReceivable || 0),
            });
          }
          setSelectedPerson((prev) => {
            if (!prev) return null;
            return loadedPersons.find((p) => Number(p.id) === Number(prev.id)) || prev;
          });
        }
      } catch (err: any) {
        showToast('error', err?.message || 'Failed to load Local Udhar Register.');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [showToast]
  );

  const loadPersonLedger = useCallback(
    async (person: LocalUdharPerson) => {
      setViewMode('register');
      setSelectedPerson(person);
      setLedgerLoading(true);
      try {
        const res = await api.getLocalUdharPersonLedger(person.id);
        if (res?.success) {
          if (res.person) {
            setSelectedPerson(res.person);
          }
          setLedgerRows(Array.isArray(res.ledger) ? res.ledger : []);
        }
      } catch (err: any) {
        showToast('error', err?.message || 'Failed to load person ledger.');
      } finally {
        setLedgerLoading(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    loadRegister();
  }, [loadRegister]);

  // Keyboard shortcuts for fast entry
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeModal) {
        setActiveModal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeModal]);

  const bankAccountsOnly = useMemo(
    () =>
      cashBankAccounts.filter(
        (a) =>
          a.account_group === 'Bank' ||
          a.account_group === 'Bank Accounts' ||
          a.account_code === '1020'
      ),
    [cashBankAccounts]
  );

  const personByIdMap = useMemo(() => {
    const m = new Map<number, LocalUdharPerson>();
    persons.forEach((p) => m.set(Number(p.id), p));
    return m;
  }, [persons]);

  const filteredPersons = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return persons;
    return persons.filter(
      (p) =>
        String(p.person_name || '').toLowerCase().includes(q) ||
        String(p.mobile_number || '').toLowerCase().includes(q)
    );
  }, [persons, searchQuery]);

  const selectablePersons = useMemo(() => {
    const q = personFilterText.trim().toLowerCase();
    if (!q) return persons;
    return persons.filter(
      (p) =>
        String(p.person_name || '').toLowerCase().includes(q) ||
        String(p.mobile_number || '').toLowerCase().includes(q)
    );
  }, [persons, personFilterText]);

  const selectedFormPerson = useMemo(
    () => persons.find((p) => String(p.id) === String(formPersonId)) || null,
    [persons, formPersonId]
  );

  // ============================================================================
  // REPORTING COMPUTATIONS (100% offline-compatible from persons & transactions)
  // ============================================================================
  const reportTransactionsFiltered = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    const pidFilter = reportPersonId ? Number(reportPersonId) : 0;
    return allTransactions
      .filter((tx) => {
        const d = String(tx.entry_date || tx.entry_datetime || '').slice(0, 10);
        if (reportFromDate && d && d < reportFromDate) return false;
        if (reportToDate && d && d > reportToDate) return false;
        if (pidFilter > 0 && Number(tx.person_id) !== pidFilter) return false;
        if (reportEntryTypeFilter !== 'ALL' && tx.entry_type !== reportEntryTypeFilter) return false;
        if (reportModeFilter !== 'ALL') {
          if (tx.entry_type !== 'RECEIVE') return false;
          if (String(tx.payment_mode || '').toLowerCase() !== reportModeFilter.toLowerCase()) {
            return false;
          }
        }
        if (q) {
          const p = personByIdMap.get(Number(tx.person_id));
          const pName = String(tx.person_name || p?.person_name || '').toLowerCase();
          const pMobile = String(p?.mobile_number || '').toLowerCase();
          const rem = String(tx.remarks || '').toLowerCase();
          const vNo = String(tx.cash_book_voucher_number || '').toLowerCase();
          if (
            !pName.includes(q) &&
            !pMobile.includes(q) &&
            !rem.includes(q) &&
            !vNo.includes(q)
          ) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        const da = String(a.entry_datetime || a.entry_date || '');
        const db = String(b.entry_datetime || b.entry_date || '');
        if (da !== db) return da.localeCompare(db);
        return Number(a.id) - Number(b.id);
      });
  }, [
    allTransactions,
    reportFromDate,
    reportToDate,
    reportPersonId,
    reportEntryTypeFilter,
    reportModeFilter,
    reportSearch,
    personByIdMap,
  ]);

  const reportPersonSummaryRows = useMemo(() => {
    const q = reportSearch.trim().toLowerCase();
    const pidFilter = reportPersonId ? Number(reportPersonId) : 0;

    return persons
      .filter((p) => {
        if (pidFilter > 0 && Number(p.id) !== pidFilter) return false;
        if (reportOnlyOutstanding && Number(p.current_balance || 0) <= 0) return false;
        if (q) {
          const matchName = String(p.person_name || '').toLowerCase().includes(q);
          const matchMobile = String(p.mobile_number || '').toLowerCase().includes(q);
          if (!matchName && !matchMobile) return false;
        }
        return true;
      })
      .map((p) => {
        const personTxs = allTransactions.filter((t) => Number(t.person_id) === Number(p.id));
        let priorUdhar = 0;
        let priorReceived = 0;
        let periodUdhar = 0;
        let periodReceived = 0;
        let periodTxCount = 0;
        let lastDate = '';

        for (const tx of personTxs) {
          const d = String(tx.entry_date || tx.entry_datetime || '').slice(0, 10);
          const dt = String(tx.entry_datetime || tx.entry_date || '');
          if (dt > lastDate) lastDate = dt;
          const u = Number(tx.udhar_amount || 0);
          const r = Number(tx.received_amount || 0);

          if (reportFromDate && d && d < reportFromDate) {
            priorUdhar += u;
            priorReceived += r;
          } else if (!reportToDate || !d || d <= reportToDate) {
            periodUdhar += u;
            periodReceived += r;
            periodTxCount += 1;
          }
        }

        const openingBalance = round2(priorUdhar - priorReceived);
        const closingBalance = round2(openingBalance + periodUdhar - periodReceived);
        return {
          person: p,
          openingBalance,
          periodUdhar: round2(periodUdhar),
          periodReceived: round2(periodReceived),
          closingBalance,
          currentBalance: round2(Number(p.current_balance || 0)),
          periodTxCount,
          totalTxCount: personTxs.length,
          lastActivity: lastDate,
        };
      });
  }, [
    persons,
    allTransactions,
    reportFromDate,
    reportToDate,
    reportPersonId,
    reportOnlyOutstanding,
    reportSearch,
  ]);

  const reportPeriodTotals = useMemo(() => {
    let totalUdhar = 0;
    let totalReceived = 0;
    let cashReceived = 0;
    let bankReceived = 0;

    for (const tx of reportTransactionsFiltered) {
      totalUdhar += Number(tx.udhar_amount || 0);
      const r = Number(tx.received_amount || 0);
      totalReceived += r;
      if (tx.entry_type === 'RECEIVE') {
        if (String(tx.payment_mode || '').toLowerCase() === 'bank') {
          bankReceived += r;
        } else {
          cashReceived += r;
        }
      }
    }

    return {
      totalUdhar: round2(totalUdhar),
      totalReceived: round2(totalReceived),
      cashReceived: round2(cashReceived),
      bankReceived: round2(bankReceived),
      netMovement: round2(totalUdhar - totalReceived),
      txCount: reportTransactionsFiltered.length,
    };
  }, [reportTransactionsFiltered]);

  // ============================================================================
  // MODAL OPENERS
  // ============================================================================
  const openAddPersonModal = () => {
    setEditingPersonTarget(null);
    setNewPersonName('');
    setNewPersonMobile('');
    setActiveModal('add_person');
    setTimeout(() => nameInputRef.current?.focus(), 60);
  };

  const openEditPersonModal = (person: LocalUdharPerson) => {
    setEditingPersonTarget(person);
    setNewPersonName(person.person_name || '');
    setNewPersonMobile(person.mobile_number || '');
    setActiveModal('edit_person');
    setTimeout(() => nameInputRef.current?.focus(), 60);
  };

  const openAddUdharModal = (person?: LocalUdharPerson | null) => {
    const target = person || selectedPerson || persons[0] || null;
    setFormPersonId(target ? String(target.id) : '');
    setPersonFilterText('');
    setFormAmount('');
    setFormRemarks('');
    setActiveModal('add_udhar');
    setTimeout(() => amountInputRef.current?.focus(), 60);
  };

  const openReceivePaymentModal = (person?: LocalUdharPerson | null) => {
    const target = person || selectedPerson || persons[0] || null;
    setFormPersonId(target ? String(target.id) : '');
    setPersonFilterText('');
    const defaultAmt =
      target && Number(target.current_balance || 0) > 0
        ? String(Number(target.current_balance))
        : '';
    setFormAmount(defaultAmt);
    setFormRemarks('');
    setFormPaymentMode('Cash');
    setFormBankAccountId(bankAccountsOnly[0] ? String(bankAccountsOnly[0].id) : '');
    setActiveModal('receive_payment');
    setTimeout(() => amountInputRef.current?.focus(), 60);
  };

  const openEditEntryModal = (tx: {
    id: number;
    client_tx_id?: string;
    person_id: number;
    person_name?: string;
    entry_type: 'UDHAR' | 'RECEIVE' | string;
    date: string;
    udhar: number;
    received: number;
    payment_mode?: string;
    cash_bank_account_id?: number | null;
    cash_book_voucher_number?: string;
    remarks?: string;
  }) => {
    const isReceive = String(tx.entry_type || '').toUpperCase() === 'RECEIVE';
    const currentAmt = isReceive ? Number(tx.received || 0) : Number(tx.udhar || 0);
    const modeLabel: 'Cash' | 'Bank' =
      String(tx.payment_mode || '').toLowerCase() === 'bank' ? 'Bank' : 'Cash';

    setEditTarget({
      id: Number(tx.id),
      client_tx_id: tx.client_tx_id,
      person_id: Number(tx.person_id),
      person_name:
        tx.person_name || personByIdMap.get(Number(tx.person_id))?.person_name || 'Person',
      entry_type: isReceive ? 'RECEIVE' : 'UDHAR',
      date: tx.date,
      amount: currentAmt,
      payment_mode: modeLabel,
      cash_bank_account_id: tx.cash_bank_account_id
        ? String(tx.cash_bank_account_id)
        : bankAccountsOnly[0]
        ? String(bankAccountsOnly[0].id)
        : '',
      cash_book_voucher_number: tx.cash_book_voucher_number,
      remarks: String(tx.remarks || ''),
    });
    setFormAmount(String(currentAmt));
    setFormRemarks(String(tx.remarks || ''));
    setFormPaymentMode(modeLabel);
    setFormBankAccountId(
      tx.cash_bank_account_id
        ? String(tx.cash_bank_account_id)
        : bankAccountsOnly[0]
        ? String(bankAccountsOnly[0].id)
        : ''
    );
    setActiveModal('edit_entry');
    setTimeout(() => {
      amountInputRef.current?.focus();
      amountInputRef.current?.select();
    }, 60);
  };

  // ============================================================================
  // SUBMIT HANDLERS
  // ============================================================================
  const handleAddPersonSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newPersonName.trim();
    if (!trimmedName) {
      showToast('error', 'Person name is required.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.addLocalUdharPerson({
        person_name: trimmedName,
        mobile_number: newPersonMobile.trim(),
      });
      if (res?.success) {
        showToast('success', `Added "${trimmedName}" to Local Udhar Register.`);
        setActiveModal(null);
        await loadRegister(true);
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Could not add person.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditPersonSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPersonTarget) return;
    const trimmedName = newPersonName.trim();
    if (!trimmedName) {
      showToast('error', 'Person name is required.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.updateLocalUdharPerson(editingPersonTarget.id, {
        person_name: trimmedName,
        mobile_number: newPersonMobile.trim(),
        client_tx_id: editingPersonTarget.client_tx_id,
      });
      if (res?.success) {
        showToast('success', `Updated person details for "${trimmedName}".`);
        setActiveModal(null);
        await loadRegister(true);
        if (selectedPerson && Number(selectedPerson.id) === Number(editingPersonTarget.id)) {
          await loadPersonLedger(res.person || { ...selectedPerson, person_name: trimmedName, mobile_number: newPersonMobile.trim() });
        }
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Could not update person details.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddUdharSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const pid = Number(formPersonId);
    const amt = Number(formAmount);
    if (!pid) {
      showToast('error', 'Please select a person.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Please enter a valid Udhar amount greater than 0.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.addLocalUdharEntry({
        person_id: pid,
        person_name: selectedFormPerson?.person_name,
        udhar_amount: amt,
        remarks: formRemarks.trim(),
      });
      if (res?.success) {
        showToast(
          'success',
          `Udhar ${formatPKR(amt)} recorded for ${selectedFormPerson?.person_name || 'person'}.`
        );
        setActiveModal(null);
        await loadRegister(true);
        if (selectedPerson && Number(selectedPerson.id) === pid) {
          await loadPersonLedger(res.person || selectedPerson);
        }
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to save Udhar entry.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReceivePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const pid = Number(formPersonId);
    const amt = Number(formAmount);
    if (!pid) {
      showToast('error', 'Please select a person.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Please enter a valid received amount greater than 0.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.receiveLocalUdharPayment({
        person_id: pid,
        person_name: selectedFormPerson?.person_name,
        received_amount: amt,
        payment_mode: formPaymentMode,
        cash_bank_account_id:
          formPaymentMode === 'Bank' && formBankAccountId ? Number(formBankAccountId) : null,
        remarks: formRemarks.trim(),
      });
      if (res?.success) {
        const vNo = res.voucher_number ? ` (Cashbook Receipt #${res.voucher_number})` : '';
        showToast(
          'success',
          `Received ${formatPKR(amt)} from ${selectedFormPerson?.person_name || 'person'}${vNo}.`
        );
        setActiveModal(null);
        await loadRegister(true);
        if (selectedPerson && Number(selectedPerson.id) === pid) {
          await loadPersonLedger(res.person || selectedPerson);
        }
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to record payment receipt.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditEntrySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    const amt = Number(formAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('error', 'Please enter a valid amount greater than 0.');
      return;
    }

    setSubmitting(true);
    try {
      const isReceive = editTarget.entry_type === 'RECEIVE';
      const res = await api.updateLocalUdharTransaction(editTarget.id, {
        entry_type: editTarget.entry_type,
        entry_client_tx_id: editTarget.client_tx_id,
        amount: amt,
        udhar_amount: isReceive ? undefined : amt,
        received_amount: isReceive ? amt : undefined,
        payment_mode: isReceive ? formPaymentMode : undefined,
        cash_bank_account_id:
          isReceive && formPaymentMode === 'Bank' && formBankAccountId
            ? Number(formBankAccountId)
            : isReceive
            ? null
            : undefined,
        remarks: formRemarks.trim(),
      });

      if (res?.success) {
        showToast(
          'success',
          `${isReceive ? 'Payment receipt' : 'Udhar'} updated from ${formatPKR(
            editTarget.amount
          )} to ${formatPKR(amt)} for ${editTarget.person_name}.`
        );
        setActiveModal(null);
        setEditTarget(null);
        await loadRegister(true);
        if (selectedPerson && Number(selectedPerson.id) === Number(editTarget.person_id)) {
          await loadPersonLedger(res.person || selectedPerson);
        }
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to update transaction.');
    } finally {
      setSubmitting(false);
    }
  };

  // ============================================================================
  // EXCEL (.xlsx) & PRINT EXPORTS
  // ============================================================================
  const formatDateTimeDisplay = (raw?: string) => {
    if (!raw) return '—';
    const str = String(raw).trim();
    const datePart = str.slice(0, 10);
    const timePart = str.length > 10 ? str.slice(11, 16) : '';
    const formattedDate = formatAppDate(datePart);
    return timePart ? `${formattedDate} ${timePart}` : formattedDate;
  };

  const handleExportRegisterOrReportExcel = () => {
    try {
      const todayIso = getPakistanDateISO();
      const wb = XLSX.utils.book_new();

      const useFilteredReport = viewMode === 'reports';
      const summarySource = useFilteredReport
        ? reportPersonSummaryRows
        : filteredPersons.map((p) => ({
            person: p,
            openingBalance: 0,
            periodUdhar: Number(p.total_udhar || 0),
            periodReceived: Number(p.total_received || 0),
            closingBalance: Number(p.current_balance || 0),
            currentBalance: Number(p.current_balance || 0),
            totalTxCount: allTransactions.filter((t) => Number(t.person_id) === Number(p.id)).length,
            lastActivity: p.updated_at || p.created_at || '',
          }));

      const personRows = summarySource.map((row, idx) =>
        useFilteredReport
          ? {
              '#': idx + 1,
              'Person Name': row.person.person_name,
              'Mobile Number': row.person.mobile_number || '',
              'Opening Balance (PKR)': row.openingBalance,
              'Period Udhar (PKR)': row.periodUdhar,
              'Period Received (PKR)': row.periodReceived,
              'Closing Balance (PKR)': row.closingBalance,
              'Current Balance (PKR)': row.currentBalance,
              'Last Activity': row.lastActivity ? formatDateTimeDisplay(row.lastActivity) : '',
            }
          : {
              '#': idx + 1,
              'Person Name': row.person.person_name,
              'Mobile Number': row.person.mobile_number || '',
              'Total Udhar (PKR)': round2(Number(row.person.total_udhar || 0)),
              'Total Received (PKR)': round2(Number(row.person.total_received || 0)),
              'Outstanding Balance (PKR)': round2(Number(row.person.current_balance || 0)),
              Status:
                Number(row.person.current_balance || 0) > 0
                  ? 'Receivable'
                  : Number(row.person.current_balance || 0) < 0
                  ? 'Advance'
                  : 'Settled',
            }
      );

      if (personRows.length > 0) {
        if (useFilteredReport) {
          personRows.push({
            '#': '' as any,
            'Person Name': 'TOTAL',
            'Mobile Number': `${summarySource.length} persons`,
            'Opening Balance (PKR)': round2(
              summarySource.reduce((s, r) => s + r.openingBalance, 0)
            ),
            'Period Udhar (PKR)': round2(summarySource.reduce((s, r) => s + r.periodUdhar, 0)),
            'Period Received (PKR)': round2(
              summarySource.reduce((s, r) => s + r.periodReceived, 0)
            ),
            'Closing Balance (PKR)': round2(
              summarySource.reduce((s, r) => s + r.closingBalance, 0)
            ),
            'Current Balance (PKR)': round2(
              summarySource.reduce((s, r) => s + r.currentBalance, 0)
            ),
            'Last Activity': '',
          });
        } else {
          personRows.push({
            '#': '' as any,
            'Person Name': 'TOTAL',
            'Mobile Number': `${summarySource.length} persons`,
            'Total Udhar (PKR)': round2(
              summarySource.reduce((s, r) => s + Number(r.person.total_udhar || 0), 0)
            ),
            'Total Received (PKR)': round2(
              summarySource.reduce((s, r) => s + Number(r.person.total_received || 0), 0)
            ),
            'Outstanding Balance (PKR)': round2(
              summarySource.reduce((s, r) => s + Number(r.person.current_balance || 0), 0)
            ),
            Status: '',
          });
        }
      }

      const wsPersons = buildAutoSizedSheet(personRows, [
        '#',
        'Person Name',
        'Mobile Number',
        'Total Udhar (PKR)',
        'Total Received (PKR)',
        'Outstanding Balance (PKR)',
      ]);
      XLSX.utils.book_append_sheet(wb, wsPersons, 'Person Summary');

      const txSource = useFilteredReport ? reportTransactionsFiltered : allTransactions;
      const txRows = txSource.map((tx, idx) => {
        const p = personByIdMap.get(Number(tx.person_id));
        return {
          '#': idx + 1,
          'Date & Time': formatDateTimeDisplay(tx.entry_datetime || tx.entry_date),
          'Person Name': tx.person_name || p?.person_name || '',
          'Mobile Number': p?.mobile_number || '',
          Type: tx.entry_type === 'RECEIVE' ? 'Payment Received' : 'Udhar',
          'Payment Mode': tx.entry_type === 'RECEIVE' ? tx.payment_mode || 'Cash' : '',
          'Cashbook Voucher #': tx.cash_book_voucher_number || '',
          Remarks: tx.remarks || '',
          'Udhar (PKR)': round2(Number(tx.udhar_amount || 0)),
          'Received (PKR)': round2(Number(tx.received_amount || 0)),
        };
      });

      if (txRows.length > 0) {
        txRows.push({
          '#': '' as any,
          'Date & Time': '',
          'Person Name': 'TOTAL',
          'Mobile Number': '',
          Type: `${txSource.length} entries`,
          'Payment Mode': '',
          'Cashbook Voucher #': '',
          Remarks: '',
          'Udhar (PKR)': round2(txSource.reduce((s, t) => s + Number(t.udhar_amount || 0), 0)),
          'Received (PKR)': round2(
            txSource.reduce((s, t) => s + Number(t.received_amount || 0), 0)
          ),
        });
      }

      const wsTxs = buildAutoSizedSheet(txRows, [
        '#',
        'Date & Time',
        'Person Name',
        'Type',
        'Payment Mode',
        'Cashbook Voucher #',
        'Remarks',
        'Udhar (PKR)',
        'Received (PKR)',
      ]);
      XLSX.utils.book_append_sheet(wb, wsTxs, 'Transactions History');

      const recRows = [
        {
          Metric: 'Monthly Customer Receivable (Formal Accounts)',
          'Amount (PKR)': receivables.monthlyCustomerReceivable,
          Notes: `${receivables.formalCustomerCount} formal customer account(s)`,
        },
        {
          Metric: 'Local Udhar Receivable',
          'Amount (PKR)': receivables.localUdharReceivable,
          Notes: `${receivables.localUdharActiveCount} active of ${persons.length} persons`,
        },
        {
          Metric: 'Grand Total Receivable (Combined)',
          'Amount (PKR)': receivables.grandTotalReceivable,
          Notes: 'Monthly Customer + Local Udhar',
        },
        {
          Metric: 'Report Date Range',
          'Amount (PKR)': '' as any,
          Notes: useFilteredReport
            ? `${reportFromDate || 'Start'} to ${reportToDate || todayIso}`
            : 'All Records',
        },
      ];
      const wsRec = buildAutoSizedSheet(recRows);
      XLSX.utils.book_append_sheet(wb, wsRec, 'Receivables Summary');

      const filename = useFilteredReport
        ? `AMS_Local_Udhar_Report_${reportFromDate || 'All'}_to_${reportToDate || todayIso}.xlsx`
        : `AMS_Local_Udhar_Register_${todayIso}.xlsx`;
      XLSX.writeFile(wb, filename);
      showToast('success', `Exported ${filename} successfully.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to export Excel file.');
    }
  };

  const handleExportPersonLedgerExcel = () => {
    if (!selectedPerson) return;
    try {
      const todayIso = getPakistanDateISO();
      const rows = ledgerRows.map((row) => ({
        Date: formatDateTimeDisplay(row.date),
        Description: row.description,
        'Udhar (PKR)': round2(Number(row.udhar || 0)),
        'Received (PKR)': round2(Number(row.received || 0)),
        'Balance (PKR)': round2(Number(row.balance || 0)),
      }));

      const totalU = round2(ledgerRows.reduce((s, r) => s + Number(r.udhar || 0), 0));
      const totalR = round2(ledgerRows.reduce((s, r) => s + Number(r.received || 0), 0));
      rows.push({
        Date: '',
        Description: `TOTAL (${selectedPerson.person_name}${
          selectedPerson.mobile_number ? ` - ${selectedPerson.mobile_number}` : ''
        })`,
        'Udhar (PKR)': totalU,
        'Received (PKR)': totalR,
        'Balance (PKR)': round2(Number(selectedPerson.current_balance || 0)),
      });

      const wb = XLSX.utils.book_new();
      const ws = buildAutoSizedSheet(rows, [
        'Date',
        'Description',
        'Udhar (PKR)',
        'Received (PKR)',
        'Balance (PKR)',
      ]);
      XLSX.utils.book_append_sheet(wb, ws, 'Person Ledger');

      const safeName = String(selectedPerson.person_name || 'Person')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 32);
      const filename = `Local_Udhar_Ledger_${safeName}_${todayIso}.xlsx`;
      XLSX.writeFile(wb, filename);
      showToast('success', `Exported ${filename} successfully.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to export person ledger.');
    }
  };

  const applyDatePreset = (preset: 'today' | 'month' | 'last30' | 'all') => {
    const today = getPakistanDateISO();
    if (preset === 'today') {
      setReportFromDate(today);
      setReportToDate(today);
    } else if (preset === 'month') {
      setReportFromDate(getPakistanMonthStartISO());
      setReportToDate(today);
    } else if (preset === 'last30') {
      setReportFromDate(addDaysToIsoDate(today, -29));
      setReportToDate(today);
    } else {
      setReportFromDate('');
      setReportToDate('');
    }
  };

  return (
    <div className="space-y-4">
      {/* Toast Notification */}
      {notice && (
        <div
          className={`flex items-center justify-between px-4 py-2.5 rounded-lg border text-sm font-medium shadow-sm ${
            notice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-slate-400 hover:text-slate-600"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Top Header & Quick Action Buttons */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <BookOpen className="w-5 h-5 text-emerald-600" />
              <h1 className="text-lg font-bold text-slate-900">Local Udhar Register</h1>
              <span className="text-xs font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                Separate from Customer Master
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Fast register for occasional local credit persons with automatic Cashbook Receipt
              posting, entry editing, reporting, and Excel export.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 mr-1">
              <button
                type="button"
                onClick={() => setViewMode('register')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                  viewMode === 'register'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5" />
                Register & Ledger
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedPerson(null);
                  setViewMode('reports');
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                  viewMode === 'reports'
                    ? 'bg-white text-emerald-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                Reports & Export
              </button>
            </div>

            <button
              type="button"
              onClick={openAddPersonModal}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Add Person
            </button>
            <button
              type="button"
              onClick={() => openAddUdharModal(selectedPerson)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition-colors cursor-pointer"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              Add Udhar
            </button>
            <button
              type="button"
              onClick={() => openReceivePaymentModal(selectedPerson)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 transition-colors cursor-pointer"
            >
              <Banknote className="w-3.5 h-3.5" />
              Receive Payment
            </button>
            <button
              type="button"
              onClick={handleExportRegisterOrReportExcel}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200 hover:bg-teal-100 transition-colors cursor-pointer"
              title="Export Register & Transactions to Excel (.xlsx)"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Export Excel
            </button>
            <button
              type="button"
              onClick={() => loadRegister()}
              className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-50 transition-colors cursor-pointer"
              title="Refresh Register"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Receivable Integration Strip: 3 Required Amounts */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4 pt-3 border-t border-slate-100">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">
                Monthly Customer Receivable
              </span>
              <Users className="w-4 h-4 text-blue-600" />
            </div>
            <div className="text-base font-bold text-slate-900 font-mono mt-1">
              {formatPKR(receivables.monthlyCustomerReceivable)}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Formal Customer Accounts ({receivables.formalCustomerCount})
            </div>
          </div>

          <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3.5 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-800">Local Udhar Receivable</span>
              <BookOpen className="w-4 h-4 text-amber-600" />
            </div>
            <div className="text-base font-bold text-amber-900 font-mono mt-1">
              {formatPKR(receivables.localUdharReceivable)}
            </div>
            <div className="text-[11px] text-amber-700 mt-0.5">
              {receivables.localUdharActiveCount} active of {persons.length} registered persons
            </div>
          </div>

          <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-3.5 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-emerald-800">
                Grand Total Receivable
              </span>
              <Wallet className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="text-base font-bold text-emerald-900 font-mono mt-1">
              {formatPKR(receivables.grandTotalReceivable)}
            </div>
            <div className="text-[11px] text-emerald-700 mt-0.5">
              Monthly Customer + Local Udhar Combined
            </div>
          </div>
        </div>
      </div>

      {/* REPORTS & EXPORT VIEW */}
      {viewMode === 'reports' ? (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm space-y-3">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700">
                  <Filter className="w-3.5 h-3.5 text-emerald-600" />
                  Report Mode:
                </span>
                <button
                  type="button"
                  onClick={() => setReportType('person_summary')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                    reportType === 'person_summary'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  Person Balance Summary
                </button>
                <button
                  type="button"
                  onClick={() => setReportType('daybook')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer ${
                    reportType === 'daybook'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  Transactions Daybook (Edit Entries)
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportRegisterOrReportExcel}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Export Report to Excel (.xlsx)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    printReportDocument(
                      reportPrintRef.current,
                      `Abrar Medical Store - Local Udhar ${
                        reportType === 'person_summary' ? 'Balance Report' : 'Transactions Report'
                      }`,
                      { paperSize: 'a4', orientation: 'portrait', margin: 'compact' }
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print Report
                </button>
              </div>
            </div>

            {/* Filter Row */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 pt-2 border-t border-slate-100">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  From Date
                </label>
                <div className="relative">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="date"
                    value={reportFromDate}
                    onChange={(e) => setReportFromDate(e.target.value)}
                    className="w-full pl-8 pr-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  To Date
                </label>
                <div className="relative">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="date"
                    value={reportToDate}
                    onChange={(e) => setReportToDate(e.target.value)}
                    className="w-full pl-8 pr-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Person Filter
                </label>
                <select
                  value={reportPersonId}
                  onChange={(e) => setReportPersonId(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">All Persons ({persons.length})</option>
                  {persons.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.person_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Search Name / Remarks
                </label>
                <input
                  type="text"
                  value={reportSearch}
                  onChange={(e) => setReportSearch(e.target.value)}
                  placeholder="Name, mobile, voucher, note..."
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                />
              </div>

              {reportType === 'daybook' ? (
                <>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Entry Type
                    </label>
                    <select
                      value={reportEntryTypeFilter}
                      onChange={(e) =>
                        setReportEntryTypeFilter(e.target.value as 'ALL' | 'UDHAR' | 'RECEIVE')
                      }
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="ALL">All Entries</option>
                      <option value="UDHAR">Udhar Only</option>
                      <option value="RECEIVE">Payment Received Only</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Payment Mode
                    </label>
                    <select
                      value={reportModeFilter}
                      onChange={(e) =>
                        setReportModeFilter(e.target.value as 'ALL' | 'Cash' | 'Bank')
                      }
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="ALL">All Modes</option>
                      <option value="Cash">Cash Receipts</option>
                      <option value="Bank">Bank Receipts</option>
                    </select>
                  </div>
                </>
              ) : (
                <div className="sm:col-span-2 flex items-end pb-1">
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={reportOnlyOutstanding}
                      onChange={(e) => setReportOnlyOutstanding(e.target.checked)}
                      className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                    />
                    Show only persons with Outstanding Balance &gt; 0
                  </label>
                </div>
              )}
            </div>

            {/* Quick Date Presets */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-slate-500 mr-1">Quick Range:</span>
              <button
                type="button"
                onClick={() => applyDatePreset('today')}
                className="px-2 py-0.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 cursor-pointer"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => applyDatePreset('month')}
                className="px-2 py-0.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 cursor-pointer"
              >
                This Month
              </button>
              <button
                type="button"
                onClick={() => applyDatePreset('last30')}
                className="px-2 py-0.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 cursor-pointer"
              >
                Last 30 Days
              </button>
              <button
                type="button"
                onClick={() => applyDatePreset('all')}
                className="px-2 py-0.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 cursor-pointer"
              >
                All Time
              </button>
            </div>

            {/* Period Summary Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 pt-2">
              <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2">
                <div className="text-[11px] font-semibold text-amber-800">Period Udhar Given</div>
                <div className="text-sm font-bold font-mono text-amber-900 mt-0.5">
                  {formatPKR(reportPeriodTotals.totalUdhar)}
                </div>
              </div>
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2">
                <div className="text-[11px] font-semibold text-emerald-800">
                  Period Payment Received
                </div>
                <div className="text-sm font-bold font-mono text-emerald-900 mt-0.5">
                  {formatPKR(reportPeriodTotals.totalReceived)}
                </div>
                <div className="text-[10px] text-emerald-700">
                  Cash: {formatPKR(reportPeriodTotals.cashReceived)} | Bank:{' '}
                  {formatPKR(reportPeriodTotals.bankReceived)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                <div className="text-[11px] font-semibold text-slate-600">Net Period Change</div>
                <div className="text-sm font-bold font-mono text-slate-900 mt-0.5">
                  {formatPKR(reportPeriodTotals.netMovement)}
                </div>
                <div className="text-[10px] text-slate-500">
                  {reportPeriodTotals.txCount} matching transactions
                </div>
              </div>
              <div className="rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2">
                <div className="text-[11px] font-semibold text-blue-800">
                  Current Local Udhar Receivable
                </div>
                <div className="text-sm font-bold font-mono text-blue-900 mt-0.5">
                  {formatPKR(receivables.localUdharReceivable)}
                </div>
              </div>
            </div>
          </div>

          {/* Printable Report Table */}
          <div
            ref={reportPrintRef}
            className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden"
          >
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Abrar Medical Store — Local Udhar{' '}
                  {reportType === 'person_summary'
                    ? 'Person Balance Summary Report'
                    : 'Transactions Daybook Report'}
                </h2>
                <p className="text-[11px] text-slate-500">
                  Period:{' '}
                  {reportFromDate || reportToDate
                    ? `${reportFromDate ? formatAppDate(reportFromDate) : 'Beginning'} to ${
                        reportToDate ? formatAppDate(reportToDate) : 'Today'
                      }`
                    : 'All Time'}
                </p>
              </div>
              <span className="text-xs font-mono text-slate-500">
                {reportType === 'person_summary'
                  ? `${reportPersonSummaryRows.length} person(s)`
                  : `${reportTransactionsFiltered.length} transaction(s)`}
              </span>
            </div>

            {reportType === 'person_summary' ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-100 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-600">
                      <th className="py-2.5 px-3 w-10">#</th>
                      <th className="py-2.5 px-3">Person Name</th>
                      <th className="py-2.5 px-3">Mobile</th>
                      <th className="py-2.5 px-3 text-right">Opening Bal</th>
                      <th className="py-2.5 px-3 text-right">Period Udhar</th>
                      <th className="py-2.5 px-3 text-right">Period Received</th>
                      <th className="py-2.5 px-3 text-right">Closing Bal</th>
                      <th className="py-2.5 px-3 text-right">Current Bal</th>
                      <th className="py-2.5 px-3 text-right no-print">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {reportPersonSummaryRows.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-slate-500">
                          No matching persons found for the selected filters.
                        </td>
                      </tr>
                    ) : (
                      reportPersonSummaryRows.map((row, idx) => (
                        <tr key={row.person.id} className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-mono text-slate-400">{idx + 1}</td>
                          <td className="py-2 px-3 font-semibold text-slate-900">
                            <button
                              type="button"
                              onClick={() => loadPersonLedger(row.person)}
                              className="hover:text-emerald-700 hover:underline text-left cursor-pointer"
                            >
                              {row.person.person_name}
                            </button>
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-600">
                            {row.person.mobile_number || '—'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-700">
                            {formatPKR(row.openingBalance)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-amber-700">
                            {row.periodUdhar > 0 ? formatPKR(row.periodUdhar) : '—'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-emerald-700">
                            {row.periodReceived > 0 ? formatPKR(row.periodReceived) : '—'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-semibold text-slate-900">
                            {formatPKR(row.closingBalance)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-amber-800">
                            {formatPKR(row.currentBalance)}
                          </td>
                          <td className="py-2 px-3 text-right no-print">
                            <button
                              type="button"
                              onClick={() => loadPersonLedger(row.person)}
                              className="px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-slate-200 cursor-pointer"
                            >
                              Ledger
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  {reportPersonSummaryRows.length > 0 && (
                    <tfoot>
                      <tr className="bg-slate-50 border-t-2 border-slate-200 text-xs font-bold text-slate-900">
                        <td colSpan={3} className="py-2.5 px-3">
                          TOTAL ({reportPersonSummaryRows.length} persons)
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono">
                          {formatPKR(
                            reportPersonSummaryRows.reduce((s, r) => s + r.openingBalance, 0)
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-amber-800">
                          {formatPKR(
                            reportPersonSummaryRows.reduce((s, r) => s + r.periodUdhar, 0)
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-emerald-800">
                          {formatPKR(
                            reportPersonSummaryRows.reduce((s, r) => s + r.periodReceived, 0)
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono">
                          {formatPKR(
                            reportPersonSummaryRows.reduce((s, r) => s + r.closingBalance, 0)
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-amber-900">
                          {formatPKR(
                            reportPersonSummaryRows.reduce(
                              (s, r) => s + (r.currentBalance > 0 ? r.currentBalance : 0),
                              0
                            )
                          )}
                        </td>
                        <td className="no-print" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-100 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-600">
                      <th className="py-2.5 px-3">Date & Time</th>
                      <th className="py-2.5 px-3">Person Name</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Remarks / Voucher</th>
                      <th className="py-2.5 px-3 text-right">Udhar</th>
                      <th className="py-2.5 px-3 text-right">Received</th>
                      <th className="py-2.5 px-3 text-right no-print">Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {reportTransactionsFiltered.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-slate-500">
                          No Local Udhar transactions match the selected filters.
                        </td>
                      </tr>
                    ) : (
                      reportTransactionsFiltered.map((tx) => {
                        const p = personByIdMap.get(Number(tx.person_id));
                        const isReceive = tx.entry_type === 'RECEIVE';
                        const remText = isReceive
                          ? `${tx.payment_mode || 'Cash'}${
                              tx.cash_book_voucher_number
                                ? ` • Voucher #${tx.cash_book_voucher_number}`
                                : ''
                            }${tx.remarks ? ` — ${tx.remarks}` : ''}`
                          : tx.remarks || '—';

                        return (
                          <tr key={tx.id} className="hover:bg-slate-50">
                            <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                              {formatDateTimeDisplay(tx.entry_datetime || tx.entry_date)}
                            </td>
                            <td className="py-2 px-3 font-semibold text-slate-900">
                              {tx.person_name || p?.person_name || '—'}
                            </td>
                            <td className="py-2 px-3">
                              <span
                                className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold ${
                                  isReceive
                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                    : 'bg-amber-50 text-amber-800 border border-amber-200'
                                }`}
                              >
                                {isReceive ? 'RECEIVE' : 'UDHAR'}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-700">{remText}</td>
                            <td className="py-2 px-3 text-right font-mono font-semibold text-amber-700">
                              {Number(tx.udhar_amount || 0) > 0
                                ? formatPKR(tx.udhar_amount)
                                : '—'}
                            </td>
                            <td className="py-2 px-3 text-right font-mono font-semibold text-emerald-700">
                              {Number(tx.received_amount || 0) > 0
                                ? formatPKR(tx.received_amount)
                                : '—'}
                            </td>
                            <td className="py-2 px-3 text-right no-print">
                              <button
                                type="button"
                                onClick={() =>
                                  openEditEntryModal({
                                    id: tx.id,
                                    client_tx_id: tx.client_tx_id,
                                    person_id: tx.person_id,
                                    person_name: tx.person_name || p?.person_name,
                                    entry_type: tx.entry_type,
                                    date: tx.entry_datetime || tx.entry_date,
                                    udhar: Number(tx.udhar_amount || 0),
                                    received: Number(tx.received_amount || 0),
                                    payment_mode: tx.payment_mode,
                                    cash_bank_account_id: tx.cash_bank_account_id,
                                    cash_book_voucher_number: tx.cash_book_voucher_number,
                                    remarks: tx.remarks,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-amber-50 hover:text-amber-800 hover:border-amber-200 cursor-pointer"
                                title="Edit amount or remarks"
                              >
                                <Pencil className="w-3 h-3" />
                                Edit
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  {reportTransactionsFiltered.length > 0 && (
                    <tfoot>
                      <tr className="bg-slate-50 border-t-2 border-slate-200 text-xs font-bold text-slate-900">
                        <td colSpan={4} className="py-2.5 px-3">
                          TOTAL ({reportTransactionsFiltered.length} entries)
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-amber-800">
                          {formatPKR(reportPeriodTotals.totalUdhar)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-emerald-800">
                          {formatPKR(reportPeriodTotals.totalReceived)}
                        </td>
                        <td className="no-print" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            )}
          </div>
        </div>
      ) : selectedPerson ? (
        /* PERSON LEDGER VIEW */
        <div
          ref={ledgerPrintRef}
          className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden"
        >
          <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setSelectedPerson(null)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 cursor-pointer no-print"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back to Main Register
              </button>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-bold text-slate-900">
                    {selectedPerson.person_name} — Person Ledger
                  </h2>
                  {selectedPerson.mobile_number && (
                    <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                      <Phone className="w-3 h-3" />
                      {selectedPerson.mobile_number}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => openEditPersonModal(selectedPerson)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-100 cursor-pointer no-print"
                    title="Edit person name or mobile"
                  >
                    <Pencil className="w-3 h-3" />
                    Edit Person
                  </button>
                </div>
                <p className="text-xs text-slate-500">
                  Outstanding Balance:{' '}
                  <span className="font-mono font-bold text-slate-900">
                    {formatPKR(selectedPerson.current_balance)}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 no-print">
              <button
                type="button"
                onClick={handleExportPersonLedgerExcel}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200 hover:bg-teal-100 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Export Excel
              </button>
              <button
                type="button"
                onClick={() =>
                  printReportDocument(
                    ledgerPrintRef.current,
                    `Local Udhar Ledger - ${selectedPerson.person_name}`,
                    { paperSize: 'a4', orientation: 'portrait', margin: 'compact' }
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                Print
              </button>
              <button
                type="button"
                onClick={() => openAddUdharModal(selectedPerson)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Udhar
              </button>
              <button
                type="button"
                onClick={() => openReceivePaymentModal(selectedPerson)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
              >
                <Banknote className="w-3.5 h-3.5" />
                Receive Payment
              </button>
            </div>
          </div>

          {/* Person Ledger Table: Date | Description | Udhar | Received | Balance (+ non-printed Edit action) */}
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-100 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-600">
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-4">Description</th>
                  <th className="py-2.5 px-4 text-right">Udhar</th>
                  <th className="py-2.5 px-4 text-right">Received</th>
                  <th className="py-2.5 px-4 text-right">Balance</th>
                  <th className="py-2.5 px-3 text-right no-print">Edit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {ledgerLoading ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      <Loader2 className="w-5 h-5 animate-spin inline-block mr-2" />
                      Loading ledger history...
                    </td>
                  </tr>
                ) : ledgerRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      No transactions recorded for {selectedPerson.person_name} yet.
                    </td>
                  </tr>
                ) : (
                  ledgerRows.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50/80">
                      <td className="py-2.5 px-4 font-mono text-slate-600 whitespace-nowrap">
                        {formatDateTimeDisplay(row.date)}
                      </td>
                      <td className="py-2.5 px-4 text-slate-800">{row.description}</td>
                      <td className="py-2.5 px-4 text-right font-mono font-semibold text-amber-700">
                        {row.udhar > 0 ? formatPKR(row.udhar) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono font-semibold text-emerald-700">
                        {row.received > 0 ? formatPKR(row.received) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono font-bold text-slate-900">
                        {formatPKR(row.balance)}
                      </td>
                      <td className="py-2.5 px-3 text-right no-print">
                        <button
                          type="button"
                          onClick={() =>
                            openEditEntryModal({
                              id: row.id,
                              client_tx_id: row.client_tx_id,
                              person_id: selectedPerson.id,
                              person_name: selectedPerson.person_name,
                              entry_type: row.entry_type,
                              date: row.date,
                              udhar: Number(row.udhar || 0),
                              received: Number(row.received || 0),
                              payment_mode: row.payment_mode,
                              cash_bank_account_id: row.cash_bank_account_id,
                              cash_book_voucher_number: row.cash_book_voucher_number,
                              remarks: row.remarks,
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-amber-50 hover:text-amber-800 hover:border-amber-200 cursor-pointer"
                          title="Edit amount or remarks"
                        >
                          <Pencil className="w-3 h-3" />
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {ledgerRows.length > 0 && (
                <tfoot>
                  <tr className="bg-slate-50 border-t-2 border-slate-200 text-xs font-bold text-slate-900">
                    <td className="py-2.5 px-4" colSpan={2}>
                      Total
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-amber-800">
                      {formatPKR(
                        ledgerRows.reduce((sum, r) => sum + Number(r.udhar || 0), 0)
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-emerald-800">
                      {formatPKR(
                        ledgerRows.reduce((sum, r) => sum + Number(r.received || 0), 0)
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-slate-900">
                      {formatPKR(selectedPerson.current_balance)}
                    </td>
                    <td className="py-2.5 px-3 no-print" />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      ) : (
        /* MAIN REGISTER VIEW */
        <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="p-3.5 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search person by name or mobile number..."
                className="w-full pl-9 pr-8 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              <span className="text-slate-500">
                Showing <strong className="text-slate-800">{filteredPersons.length}</strong> of{' '}
                <strong className="text-slate-800">{persons.length}</strong> persons
              </span>
              <div className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 font-semibold">
                Total Local Udhar Receivable:{' '}
                <span className="font-mono font-bold">
                  {formatPKR(receivables.localUdharReceivable)}
                </span>
              </div>
              {onOpenCashBook && (
                <button
                  type="button"
                  onClick={onOpenCashBook}
                  className="text-xs font-semibold text-emerald-700 hover:underline cursor-pointer"
                >
                  Open Cashbook
                </button>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-100 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-600">
                  <th className="py-2.5 px-4 w-12">#</th>
                  <th className="py-2.5 px-4">Person Name</th>
                  <th className="py-2.5 px-4">Mobile Number</th>
                  <th className="py-2.5 px-4 text-right">Outstanding Balance</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-500">
                      <Loader2 className="w-5 h-5 animate-spin inline-block mr-2" />
                      Loading Local Udhar Register...
                    </td>
                  </tr>
                ) : filteredPersons.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-500">
                      {searchQuery
                        ? `No person matching "${searchQuery}".`
                        : 'No persons registered yet. Click "Add Person" to start.'}
                    </td>
                  </tr>
                ) : (
                  filteredPersons.map((person, index) => {
                    const balance = Number(person.current_balance || 0);
                    return (
                      <tr
                        key={person.id}
                        className="hover:bg-slate-50/90 transition-colors"
                      >
                        <td className="py-2.5 px-4 font-mono text-slate-400">{index + 1}</td>
                        <td className="py-2.5 px-4">
                          <button
                            type="button"
                            onClick={() => loadPersonLedger(person)}
                            className="font-semibold text-slate-900 hover:text-emerald-700 hover:underline text-left cursor-pointer"
                          >
                            {person.person_name}
                          </button>
                        </td>
                        <td className="py-2.5 px-4 font-mono text-slate-600">
                          {person.mobile_number || '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono font-bold">
                          <span
                            className={
                              balance > 0
                                ? 'text-amber-700'
                                : balance < 0
                                ? 'text-emerald-700'
                                : 'text-slate-400'
                            }
                          >
                            {formatPKR(balance)}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => openAddUdharModal(person)}
                              className="px-2.5 py-1 rounded text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 cursor-pointer"
                            >
                              + Udhar
                            </button>
                            <button
                              type="button"
                              onClick={() => openReceivePaymentModal(person)}
                              className="px-2.5 py-1 rounded text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100 cursor-pointer"
                            >
                              Receive
                            </button>
                            <button
                              type="button"
                              onClick={() => loadPersonLedger(person)}
                              className="px-2.5 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-slate-200 cursor-pointer"
                              title="Open ledger & edit Udhar entries"
                            >
                              Ledger
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditPersonModal(person)}
                              className="p-1 rounded text-slate-500 border border-slate-200 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
                              title="Edit person name or mobile"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {filteredPersons.length > 0 && (
                <tfoot>
                  <tr className="bg-slate-50 border-t-2 border-slate-200 text-xs font-bold text-slate-900">
                    <td colSpan={3} className="py-2.5 px-4">
                      Total Local Udhar Receivable ({filteredPersons.length} persons)
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-amber-800">
                      {formatPKR(
                        filteredPersons.reduce(
                          (sum, p) =>
                            sum +
                            (Number(p.current_balance || 0) > 0
                              ? Number(p.current_balance || 0)
                              : 0),
                          0
                        )
                      )}
                    </td>
                    <td className="py-2.5 px-4" />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* Modal 1: Add Person / Edit Person */}
      {(activeModal === 'add_person' || activeModal === 'edit_person') && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                {activeModal === 'edit_person' ? (
                  <Pencil className="w-4 h-4 text-emerald-400" />
                ) : (
                  <UserPlus className="w-4 h-4 text-emerald-400" />
                )}
                <h3 className="text-sm font-bold">
                  {activeModal === 'edit_person'
                    ? 'Edit Local Udhar Person'
                    : 'Add Local Udhar Person'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form
              onSubmit={
                activeModal === 'edit_person' ? handleEditPersonSubmit : handleAddPersonSubmit
              }
              className="p-4 space-y-3"
            >
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Person Name <span className="text-rose-600">*</span>
                </label>
                <input
                  ref={nameInputRef}
                  type="text"
                  required
                  value={newPersonName}
                  onChange={(e) => setNewPersonName(e.target.value)}
                  placeholder="Enter full name..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Mobile Number <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={newPersonMobile}
                  onChange={(e) => setNewPersonMobile(e.target.value)}
                  placeholder="03XX-XXXXXXX"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900 font-mono"
                />
              </div>
              <p className="text-[11px] text-slate-500">
                No formal Customer Master account will be created.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setActiveModal(null)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {activeModal === 'edit_person' ? 'Update Person' : 'Save Person'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal 2: Add Udhar */}
      {activeModal === 'add_udhar' && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-4 py-3 bg-amber-600 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PlusCircle className="w-4 h-4" />
                <h3 className="text-sm font-bold">Add Udhar Entry</h3>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="text-amber-100 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAddUdharSubmit} className="p-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Select Person <span className="text-rose-600">*</span>
                </label>
                {persons.length > 8 && (
                  <input
                    type="text"
                    value={personFilterText}
                    onChange={(e) => setPersonFilterText(e.target.value)}
                    placeholder="Type to filter person list..."
                    className="w-full px-2.5 py-1.5 mb-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50"
                  />
                )}
                <select
                  required
                  value={formPersonId}
                  onChange={(e) => setFormPersonId(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 bg-white"
                >
                  <option value="">-- Select Person --</option>
                  {selectablePersons.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.person_name}
                      {p.mobile_number ? ` (${p.mobile_number})` : ''} — Bal:{' '}
                      {formatPKR(p.current_balance)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Udhar Amount (PKR) <span className="text-rose-600">*</span>
                </label>
                <input
                  ref={amountInputRef}
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  value={formAmount}
                  onChange={(e) => setFormAmount(e.target.value)}
                  placeholder="Enter amount..."
                  className="w-full px-3 py-2 text-sm font-mono font-bold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Remarks <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={formRemarks}
                  onChange={(e) => setFormRemarks(e.target.value)}
                  placeholder="Optional medicine / bill note..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <p className="text-[11px] text-slate-500">
                Date and time are saved automatically.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setActiveModal(null)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Save Udhar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal 3: Receive Payment */}
      {activeModal === 'receive_payment' && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-4 py-3 bg-emerald-600 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Banknote className="w-4 h-4" />
                <h3 className="text-sm font-bold">Receive Local Udhar Payment</h3>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="text-emerald-100 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleReceivePaymentSubmit} className="p-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Select Person <span className="text-rose-600">*</span>
                </label>
                {persons.length > 8 && (
                  <input
                    type="text"
                    value={personFilterText}
                    onChange={(e) => setPersonFilterText(e.target.value)}
                    placeholder="Type to filter person list..."
                    className="w-full px-2.5 py-1.5 mb-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50"
                  />
                )}
                <select
                  required
                  value={formPersonId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setFormPersonId(nextId);
                    const found = persons.find((p) => String(p.id) === nextId);
                    if (found && Number(found.current_balance || 0) > 0 && !formAmount) {
                      setFormAmount(String(found.current_balance));
                    }
                  }}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white"
                >
                  <option value="">-- Select Person --</option>
                  {selectablePersons.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.person_name}
                      {p.mobile_number ? ` (${p.mobile_number})` : ''} — Outstanding:{' '}
                      {formatPKR(p.current_balance)}
                    </option>
                  ))}
                </select>
                {selectedFormPerson && (
                  <div className="mt-1 text-[11px] text-slate-600 flex items-center justify-between">
                    <span>Current Outstanding Balance:</span>
                    <span className="font-mono font-bold text-amber-700">
                      {formatPKR(selectedFormPerson.current_balance)}
                    </span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Received Amount (PKR) <span className="text-rose-600">*</span>
                </label>
                <input
                  ref={amountInputRef}
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  value={formAmount}
                  onChange={(e) => setFormAmount(e.target.value)}
                  placeholder="Enter received amount..."
                  className="w-full px-3 py-2 text-sm font-mono font-bold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Payment Mode <span className="text-rose-600">*</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setFormPaymentMode('Cash')}
                    className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border text-xs font-semibold cursor-pointer ${
                      formPaymentMode === 'Cash'
                        ? 'bg-emerald-50 border-emerald-500 text-emerald-800'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <CreditCard className="w-3.5 h-3.5" />
                    Cash
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFormPaymentMode('Bank');
                      if (!formBankAccountId && bankAccountsOnly[0]) {
                        setFormBankAccountId(String(bankAccountsOnly[0].id));
                      }
                    }}
                    className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border text-xs font-semibold cursor-pointer ${
                      formPaymentMode === 'Bank'
                        ? 'bg-blue-50 border-blue-500 text-blue-800'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Building2 className="w-3.5 h-3.5" />
                    Bank
                  </button>
                </div>
              </div>

              {formPaymentMode === 'Bank' && bankAccountsOnly.length > 0 && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Bank Account
                  </label>
                  <select
                    value={formBankAccountId}
                    onChange={(e) => setFormBankAccountId(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  >
                    {bankAccountsOnly.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.account_name} ({acc.account_code})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Remarks <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={formRemarks}
                  onChange={(e) => setFormRemarks(e.target.value)}
                  placeholder="Optional receipt remarks..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <p className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                Automatically creates a linked Receipt entry in existing Cashbook and reduces
                person&apos;s outstanding balance.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setActiveModal(null)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Receive & Post Receipt
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal 4: Edit Udhar / Receipt Entry */}
      {activeModal === 'edit_entry' && editTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md overflow-hidden">
            <div
              className={`px-4 py-3 text-white flex items-center justify-between ${
                editTarget.entry_type === 'RECEIVE' ? 'bg-emerald-700' : 'bg-amber-600'
              }`}
            >
              <div className="flex items-center gap-2">
                <Pencil className="w-4 h-4" />
                <h3 className="text-sm font-bold">
                  {editTarget.entry_type === 'RECEIVE'
                    ? 'Edit Received Payment Entry'
                    : 'Edit Udhar Amount'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveModal(null);
                  setEditTarget(null);
                }}
                className="text-white/80 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleEditEntrySubmit} className="p-4 space-y-3">
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Person:</span>
                  <span className="font-bold text-slate-900">{editTarget.person_name}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Original Date:</span>
                  <span className="font-mono text-slate-700">
                    {formatDateTimeDisplay(editTarget.date)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Previous Amount:</span>
                  <span className="font-mono font-bold text-slate-900">
                    {formatPKR(editTarget.amount)}
                  </span>
                </div>
                {editTarget.cash_book_voucher_number && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Cashbook Voucher:</span>
                    <span className="font-mono font-semibold text-emerald-700">
                      #{editTarget.cash_book_voucher_number}
                    </span>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {editTarget.entry_type === 'RECEIVE'
                    ? 'Corrected Received Amount (PKR)'
                    : 'Corrected Udhar Amount (PKR)'}{' '}
                  <span className="text-rose-600">*</span>
                </label>
                <input
                  ref={amountInputRef}
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  value={formAmount}
                  onChange={(e) => setFormAmount(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono font-bold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              {editTarget.entry_type === 'RECEIVE' && (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Payment Mode
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setFormPaymentMode('Cash')}
                        className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border text-xs font-semibold cursor-pointer ${
                          formPaymentMode === 'Cash'
                            ? 'bg-emerald-50 border-emerald-500 text-emerald-800'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        Cash
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setFormPaymentMode('Bank');
                          if (!formBankAccountId && bankAccountsOnly[0]) {
                            setFormBankAccountId(String(bankAccountsOnly[0].id));
                          }
                        }}
                        className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border text-xs font-semibold cursor-pointer ${
                          formPaymentMode === 'Bank'
                            ? 'bg-blue-50 border-blue-500 text-blue-800'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <Building2 className="w-3.5 h-3.5" />
                        Bank
                      </button>
                    </div>
                  </div>

                  {formPaymentMode === 'Bank' && bankAccountsOnly.length > 0 && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Bank Account
                      </label>
                      <select
                        value={formBankAccountId}
                        onChange={(e) => setFormBankAccountId(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                      >
                        {bankAccountsOnly.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.account_name} ({acc.account_code})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Remarks <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={formRemarks}
                  onChange={(e) => setFormRemarks(e.target.value)}
                  placeholder="Optional correction note or medicine detail..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5">
                {editTarget.entry_type === 'RECEIVE'
                  ? 'Updates both the person balance and the linked Cashbook Receipt voucher without creating duplicate entries.'
                  : 'Automatically recalculates this person’s ledger balance and Total Local Udhar Receivable.'}
              </p>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    setActiveModal(null);
                    setEditTarget(null);
                  }}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold text-white disabled:opacity-50 cursor-pointer ${
                    editTarget.entry_type === 'RECEIVE'
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-amber-600 hover:bg-amber-700'
                  }`}
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Update Entry
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
