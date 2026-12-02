import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { getPakistanDateISO } from '../../utils/formatters';
import {
  Users2,
  Wallet,
  PlusCircle,
  Calendar,
  CheckCircle2,
  ArrowDownRight,
  ArrowUpRight,
  FileText,
  Search,
  DollarSign,
  Building,
  AlertCircle,
  X,
  Printer,
  ChevronRight,
  Layers,
} from 'lucide-react';

interface Committee {
  id: number;
  committeeNumber: string;
  committeeName: string;
  dailyInstallment: number;
  startDate: string;
  totalCommitteeAmount: number;
  expectedDurationDays: number;
  expectedReceivingDate: string;
  description: string;
  paymentAccountId: number | null;
  paymentAccountName: string;
  totalDeposited: number;
  totalReceived: number;
  netCashFlow: number;
  status: string;
  createdAt: string;
}

interface CommitteeSummary {
  totalActive: number;
  totalDailyInstallment: number;
  totalDeposited: number;
  totalReceived: number;
  todayPaymentStatus: string;
}

interface LedgerRow {
  id: number;
  date: string;
  type: string;
  description: string;
  payment: number;
  received: number;
  balance: number;
  voucherNumber: string;
  voucherId: number | null;
  accountName: string;
}

export function CommitteeManagementView() {
  const [committees, setCommittees] = useState<Committee[]>([]);
  const [summary, setSummary] = useState<CommitteeSummary>({
    totalActive: 0,
    totalDailyInstallment: 0,
    totalDeposited: 0,
    totalReceived: 0,
    todayPaymentStatus: '0 / 0 Paid Today',
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Active sub-view or modal state
  const [subView, setSubView] = useState<'dashboard' | 'ledger' | 'daily-payment' | 'add-bc' | 'receive-amount'>('dashboard');
  const [selectedCommittee, setSelectedCommittee] = useState<Committee | null>(null);
  const [ledgerData, setLedgerData] = useState<{ committee: Committee; ledger: LedgerRow[]; summary: any } | null>(null);

  // Form states
  const [accounts, setAccounts] = useState<any[]>([]);
  const [newBcForm, setNewBcForm] = useState({
    committeeNumber: '',
    committeeName: '',
    dailyInstallment: '',
    startDate: getPakistanDateISO(),
    totalCommitteeAmount: '',
    expectedDurationDays: '',
    expectedReceivingDate: '',
    description: '',
    paymentAccountId: '',
  });

  // Daily payment selection
  const [selectedCommitteeIds, setSelectedCommitteeIds] = useState<number[]>([]);
  const [paymentDate, setPaymentDate] = useState<string>(getPakistanDateISO());
  const [paymentAccountId, setPaymentAccountId] = useState<string>('');
  const [paymentRemarks, setPaymentRemarks] = useState<string>('');
  const [allowDuplicatePayment, setAllowDuplicatePayment] = useState<boolean>(false);

  // Receive amount form
  const [receiveForm, setReceiveForm] = useState({
    committeeId: '',
    amount: '',
    receivingDate: getPakistanDateISO(),
    paymentAccountId: '',
    remarks: '',
  });

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await api.getCommittees();
      if (data && data.success) {
        setCommittees(data.committees || []);
        setSummary(data.summary || {});
      } else {
        setError(data?.error || 'Failed to load committees');
      }

      const accData = await api.getAccounts();
      if (accData) {
        setAccounts(accData.accounts || accData || []);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const loadLedger = async (committee: Committee) => {
    try {
      setSelectedCommittee(committee);
      const data = await api.getCommitteeLedger(committee.id);
      if (data && data.success) {
        setLedgerData(data);
        setSubView('ledger');
      } else {
        setError(data?.error || 'Failed to load committee ledger');
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAddBc = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setError(null);
      const data = await api.addCommittee(newBcForm);
      if (data && data.success) {
        setSuccessMsg('Committee registered successfully!');
        setNewBcForm({
          committeeNumber: '',
          committeeName: '',
          dailyInstallment: '',
          startDate: getPakistanDateISO(),
          totalCommitteeAmount: '',
          expectedDurationDays: '',
          expectedReceivingDate: '',
          description: '',
          paymentAccountId: '',
        });
        setSubView('dashboard');
        fetchData();
        setTimeout(() => setSuccessMsg(null), 4000);
      } else {
        setError(data?.error || 'Failed to register committee');
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSaveDailyPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedCommitteeIds.length === 0) {
      setError('Please select at least one committee for daily payment.');
      return;
    }
    try {
      setError(null);
      const data = await api.recordCommitteePayment({
        committeeIds: selectedCommitteeIds,
        paymentDate,
        paymentAccountId: paymentAccountId ? Number(paymentAccountId) : null,
        remarks: paymentRemarks,
        allowDuplicate: allowDuplicatePayment,
      });
      if (data && data.success) {
        setSuccessMsg(`Successfully recorded daily payment! Voucher: ${data.voucherNumber} (Total PKR ${data.totalAmount?.toLocaleString()})`);
        setSelectedCommitteeIds([]);
        setPaymentRemarks('');
        setSubView('dashboard');
        fetchData();
        setTimeout(() => setSuccessMsg(null), 5000);
      } else {
        setError(data?.error || 'Failed to record daily payment');
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSaveReceiveAmount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!receiveForm.committeeId || !receiveForm.amount) {
      setError('Please select committee and enter received amount.');
      return;
    }
    try {
      setError(null);
      const data = await api.recordCommitteeReceive({
        committeeId: Number(receiveForm.committeeId),
        amount: Number(receiveForm.amount),
        receivingDate: receiveForm.receivingDate,
        paymentAccountId: receiveForm.paymentAccountId ? Number(receiveForm.paymentAccountId) : null,
        remarks: receiveForm.remarks,
      });
      if (data && data.success) {
        setSuccessMsg(`Successfully received committee amount! Voucher: ${data.voucherNumber} (PKR ${data.amount?.toLocaleString()})`);
        setReceiveForm({
          committeeId: '',
          amount: '',
          receivingDate: getPakistanDateISO(),
          paymentAccountId: '',
          remarks: '',
        });
        setSubView('dashboard');
        fetchData();
        setTimeout(() => setSuccessMsg(null), 5000);
      } else {
        setError(data?.error || 'Failed to record committee receiving');
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const cashBankAccounts = accounts.filter(
    (a) => a.accountGroup === 'Cash in Hand' || a.accountGroup === 'Bank' || a.mainGroup === 'FINANCIAL ACCOUNTS'
  );

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header & Sub-Navigation */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Layers className="w-7 h-7 text-emerald-600" />
            Committee (BC) Management
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Manage daily BC committee installments, committee receiving, ledgers, and cashbook integration.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => setSubView('dashboard')}
            className={`px-4 py-2 text-sm font-medium rounded-lg transition-all ${
              subView === 'dashboard'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            Dashboard
          </button>
          <button
            onClick={() => {
              setSelectedCommitteeIds(committees.filter((c) => c.status === 'Active').map((c) => c.id));
              setSubView('daily-payment');
            }}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 shadow-sm flex items-center gap-1.5"
          >
            <DollarSign className="w-4 h-4" />
            Daily Payment Entry
          </button>
          <button
            onClick={() => setSubView('receive-amount')}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-emerald-700 text-white hover:bg-emerald-800 shadow-sm flex items-center gap-1.5"
          >
            <ArrowDownRight className="w-4 h-4" />
            Receive Committee
          </button>
          <button
            onClick={() => setSubView('add-bc')}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 shadow-sm flex items-center gap-1.5"
          >
            <PlusCircle className="w-4 h-4" />
            Add New BC
          </button>
        </div>
      </div>

      {/* Notifications */}
      {error && (
        <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0" />
            <span className="text-sm font-medium">{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-red-400 hover:text-red-600">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMsg && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
            <span className="text-sm font-medium">{successMsg}</span>
          </div>
          <button onClick={() => setSuccessMsg(null)} className="text-emerald-400 hover:text-emerald-600">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 1. Dashboard View */}
      {subView === 'dashboard' && (
        <div className="space-y-6">
          {/* Summary Metric Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Active Committees</p>
              <h3 className="text-2xl font-bold text-slate-900 mt-2">{summary.totalActive}</h3>
            </div>
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Daily Installment</p>
              <h3 className="text-2xl font-bold text-blue-600 mt-2">PKR {summary.totalDailyInstallment?.toLocaleString()}</h3>
            </div>
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Total Deposited</p>
              <h3 className="text-2xl font-bold text-slate-800 mt-2">PKR {summary.totalDeposited?.toLocaleString()}</h3>
            </div>
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Total Received</p>
              <h3 className="text-2xl font-bold text-emerald-600 mt-2">PKR {summary.totalReceived?.toLocaleString()}</h3>
            </div>
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">Today's Payment Status</p>
              <h3 className="text-lg font-bold text-indigo-600 mt-2">{summary.todayPaymentStatus}</h3>
            </div>
          </div>

          {/* Committee Cards Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {committees.map((bc) => (
              <div key={bc.id} className="bg-white rounded-xl border border-slate-200 shadow-sm hover:shadow-md transition-all flex flex-col justify-between overflow-hidden">
                <div className="p-5 space-y-4">
                  <div className="flex items-start justify-between">
                    <div>
                      <span className="inline-block px-2.5 py-1 text-xs font-semibold bg-blue-50 text-blue-700 rounded-md">
                        {bc.committeeNumber}
                      </span>
                      <h3 className="text-lg font-bold text-slate-900 mt-1.5">{bc.committeeName}</h3>
                    </div>
                    <span
                      className={`px-2.5 py-1 text-xs font-medium rounded-full ${
                        bc.status === 'Active'
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {bc.status}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 text-sm">
                    <div>
                      <span className="text-slate-500 block text-xs">Daily Installment</span>
                      <span className="font-semibold text-slate-800">PKR {bc.dailyInstallment.toLocaleString()}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-xs">Start Date</span>
                      <span className="font-medium text-slate-800">{bc.startDate}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-xs">Total Deposited</span>
                      <span className="font-semibold text-blue-600">PKR {bc.totalDeposited.toLocaleString()}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-xs">Total Received</span>
                      <span className="font-semibold text-emerald-600">PKR {bc.totalReceived.toLocaleString()}</span>
                    </div>
                  </div>

                  {bc.description && (
                    <p className="text-xs text-slate-500 italic bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                      {bc.description}
                    </p>
                  )}
                </div>

                <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-between">
                  <button
                    onClick={() => loadLedger(bc)}
                    className="text-sm font-medium text-blue-600 hover:text-blue-800 flex items-center gap-1"
                  >
                    <FileText className="w-4 h-4" />
                    View Ledger
                  </button>
                  <button
                    onClick={() => {
                      setReceiveForm((prev) => ({ ...prev, committeeId: String(bc.id) }));
                      setSubView('receive-amount');
                    }}
                    className="text-sm font-medium text-emerald-700 hover:text-emerald-900 flex items-center gap-1"
                  >
                    <ArrowDownRight className="w-4 h-4" />
                    Receive Amount
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 2. Committee Ledger View */}
      {subView === 'ledger' && ledgerData && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-slate-200">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 text-xs font-semibold bg-blue-50 text-blue-700 rounded-md">
                  {ledgerData.committee.committeeNumber}
                </span>
                <h2 className="text-xl font-bold text-slate-900">{ledgerData.committee.committeeName}</h2>
              </div>
              <p className="text-sm text-slate-500 mt-1">
                Daily Installment: PKR {ledgerData.committee.dailyInstallment.toLocaleString()} | Start Date: {ledgerData.committee.startDate}
              </p>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={() => setSubView('dashboard')}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200"
              >
                Back to Dashboard
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="p-4 bg-blue-50 border border-blue-100 rounded-xl">
              <span className="text-xs text-blue-600 font-medium uppercase tracking-wider">Total Installments Paid</span>
              <h3 className="text-xl font-bold text-blue-900 mt-1">PKR {ledgerData.summary.totalInstallmentsPaid.toLocaleString()}</h3>
            </div>
            <div className="p-4 bg-emerald-50 border border-emerald-100 rounded-xl">
              <span className="text-xs text-emerald-600 font-medium uppercase tracking-wider">Total Amount Received</span>
              <h3 className="text-xl font-bold text-emerald-900 mt-1">PKR {ledgerData.summary.totalAmountReceived.toLocaleString()}</h3>
            </div>
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl">
              <span className="text-xs text-slate-500 font-medium uppercase tracking-wider">Net Cash Flow / Balance</span>
              <h3 className="text-xl font-bold text-slate-900 mt-1">PKR {ledgerData.summary.netBalance.toLocaleString()}</h3>
            </div>
          </div>

          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-700 font-semibold">
                  <th className="p-3">Date</th>
                  <th className="p-3">Description</th>
                  <th className="p-3">Voucher #</th>
                  <th className="p-3 text-right">Payment (Paid)</th>
                  <th className="p-3 text-right">Received</th>
                  <th className="p-3 text-right">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-slate-800">
                {ledgerData.ledger.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50">
                    <td className="p-3 whitespace-nowrap text-slate-600">{row.date}</td>
                    <td className="p-3 font-medium">{row.description}</td>
                    <td className="p-3 whitespace-nowrap text-blue-600 font-mono text-xs">{row.voucherNumber || '-'}</td>
                    <td className="p-3 text-right font-medium text-blue-700">{row.payment > 0 ? `PKR ${row.payment.toLocaleString()}` : '-'}</td>
                    <td className="p-3 text-right font-medium text-emerald-600">{row.received > 0 ? `PKR ${row.received.toLocaleString()}` : '-'}</td>
                    <td className="p-3 text-right font-bold text-slate-900">PKR {row.balance.toLocaleString()}</td>
                  </tr>
                ))}
                {ledgerData.ledger.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-slate-400 italic">
                      No committee transaction history found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. Daily Payment Entry Form */}
      {subView === 'daily-payment' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 max-w-3xl mx-auto space-y-6">
          <div className="flex items-center justify-between pb-4 border-b border-slate-200">
            <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
              <DollarSign className="w-6 h-6 text-blue-600" />
              Daily Committee Installment Payment
            </h2>
            <button
              onClick={() => setSubView('dashboard')}
              className="p-2 text-slate-400 hover:text-slate-600 rounded-lg"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleSaveDailyPayment} className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Payment Date</label>
                <input
                  type="date"
                  value={paymentDate}
                  onChange={(e) => setPaymentDate(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Payment Account (Cash / Bank)</label>
                <select
                  value={paymentAccountId}
                  onChange={(e) => setPaymentAccountId(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:outline-none"
                >
                  <option value="">-- Default Cash in Hand --</option>
                  {cashBankAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.accountName} ({acc.accountGroup})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-2">Select Active Committees for Payment</label>
              <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-64 overflow-y-auto">
                {committees
                  .filter((bc) => bc.status === 'Active')
                  .map((bc) => {
                    const isChecked = selectedCommitteeIds.includes(bc.id);
                    return (
                      <label key={bc.id} className="flex items-center justify-between p-3 hover:bg-slate-50 cursor-pointer">
                        <div className="flex items-center gap-3">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedCommitteeIds((prev) => [...prev, bc.id]);
                              } else {
                                setSelectedCommitteeIds((prev) => prev.filter((id) => id !== bc.id));
                              }
                            }}
                            className="w-4 h-4 text-blue-600 rounded border-slate-300 focus:ring-blue-500"
                          />
                          <div>
                            <span className="font-semibold text-slate-900">{bc.committeeName}</span>
                            <span className="text-xs text-slate-500 ml-2 font-mono">({bc.committeeNumber})</span>
                          </div>
                        </div>
                        <span className="text-sm font-bold text-blue-700">PKR {bc.dailyInstallment.toLocaleString()}</span>
                      </label>
                    );
                  })}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Remarks / Narration</label>
              <textarea
                value={paymentRemarks}
                onChange={(e) => setPaymentRemarks(e.target.value)}
                placeholder="Optional payment remarks..."
                rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="allowDup"
                checked={allowDuplicatePayment}
                onChange={(e) => setAllowDuplicatePayment(e.target.checked)}
                className="w-4 h-4 text-blue-600 rounded border-slate-300"
              />
              <label htmlFor="allowDup" className="text-xs text-slate-600">
                Allow duplicate payment if already paid today for selected committee(s).
              </label>
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setSubView('dashboard')}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-5 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 shadow-sm"
              >
                Save Payment & Generate Voucher
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 4. Add New BC Modal / View */}
      {subView === 'add-bc' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 max-w-2xl mx-auto space-y-6">
          <div className="flex items-center justify-between pb-4 border-b border-slate-200">
            <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
              <PlusCircle className="w-6 h-6 text-emerald-600" />
              Register New Committee (BC)
            </h2>
            <button onClick={() => setSubView('dashboard')} className="p-2 text-slate-400 hover:text-slate-600 rounded-lg">
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleAddBc} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">BC Number / Code</label>
                <input
                  type="text"
                  value={newBcForm.committeeNumber}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, committeeNumber: e.target.value }))}
                  placeholder="e.g. BC-003"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none font-mono"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">BC Name / Title</label>
                <input
                  type="text"
                  value={newBcForm.committeeName}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, committeeName: e.target.value }))}
                  placeholder="e.g. Committee 3"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Daily Installment Amount (PKR)</label>
                <input
                  type="number"
                  value={newBcForm.dailyInstallment}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, dailyInstallment: e.target.value }))}
                  placeholder="e.g. 5000"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Start Date</label>
                <input
                  type="date"
                  value={newBcForm.startDate}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, startDate: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Total Committee Amount (Opt.)</label>
                <input
                  type="number"
                  value={newBcForm.totalCommitteeAmount}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, totalCommitteeAmount: e.target.value }))}
                  placeholder="e.g. 1500000"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Expected Duration Days (Opt.)</label>
                <input
                  type="number"
                  value={newBcForm.expectedDurationDays}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, expectedDurationDays: e.target.value }))}
                  placeholder="e.g. 300"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Expected Receiving Date (Opt.)</label>
                <input
                  type="date"
                  value={newBcForm.expectedReceivingDate}
                  onChange={(e) => setNewBcForm((prev) => ({ ...prev, expectedReceivingDate: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Description / Remarks</label>
              <textarea
                value={newBcForm.description}
                onChange={(e) => setNewBcForm((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="Committee details or notes..."
                rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setSubView('dashboard')}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-5 py-2 text-sm font-medium rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm"
              >
                Register Committee
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 5. Receive Committee Amount Modal / View */}
      {subView === 'receive-amount' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 max-w-xl mx-auto space-y-6">
          <div className="flex items-center justify-between pb-4 border-b border-slate-200">
            <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
              <ArrowDownRight className="w-6 h-6 text-emerald-600" />
              Receive Committee Amount
            </h2>
            <button onClick={() => setSubView('dashboard')} className="p-2 text-slate-400 hover:text-slate-600 rounded-lg">
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleSaveReceiveAmount} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Select Committee</label>
              <select
                value={receiveForm.committeeId}
                onChange={(e) => setReceiveForm((prev) => ({ ...prev, committeeId: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                required
              >
                <option value="">-- Select Committee --</option>
                {committees.map((bc) => (
                  <option key={bc.id} value={bc.id}>
                    {bc.committeeNumber} - {bc.committeeName} (Deposited: PKR {bc.totalDeposited.toLocaleString()})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Received Amount (PKR)</label>
                <input
                  type="number"
                  value={receiveForm.amount}
                  onChange={(e) => setReceiveForm((prev) => ({ ...prev, amount: e.target.value }))}
                  placeholder="e.g. 1500000"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none font-bold text-emerald-700"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Receiving Date</label>
                <input
                  type="date"
                  value={receiveForm.receivingDate}
                  onChange={(e) => setReceiveForm((prev) => ({ ...prev, receivingDate: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  required
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Receiving Account (Cash / Bank)</label>
              <select
                value={receiveForm.paymentAccountId}
                onChange={(e) => setReceiveForm((prev) => ({ ...prev, paymentAccountId: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
              >
                <option value="">-- Default Cash in Hand --</option>
                {cashBankAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.accountName} ({acc.accountGroup})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase text-slate-600 mb-1">Remarks</label>
              <textarea
                value={receiveForm.remarks}
                onChange={(e) => setReceiveForm((prev) => ({ ...prev, remarks: e.target.value }))}
                placeholder="Optional receiving remarks..."
                rows={2}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setSubView('dashboard')}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-5 py-2 text-sm font-medium rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm"
              >
                Save Receipt & Generate Voucher
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
