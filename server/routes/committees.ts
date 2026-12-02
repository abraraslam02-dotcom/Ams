import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDatabase } from '../db/connection.ts';
import { getPakistanDateISO } from '../utils/pakistanTime.ts';
import { round2 } from './purchases.ts';
import { triggerPreChangeBackupIfEnabled } from '../services/backupService.ts';

export const committeesRouter = Router();

function getNextVoucherNumber(voucherType: string): string {
  const db = getDatabase();
  const prefix = `${voucherType.toUpperCase()}-2026-`;
  const lastRow = db
    .prepare('SELECT voucher_number FROM accounting_vouchers WHERE voucher_number LIKE ? ORDER BY id DESC LIMIT 1')
    .get(`${prefix}%`) as { voucher_number: string } | undefined;

  let seq = 1;
  if (lastRow?.voucher_number) {
    const m = lastRow.voucher_number.match(/(\d+)$/);
    if (m) seq = parseInt(m[1], 10) + 1;
  }
  while (
    db.prepare('SELECT id FROM accounting_vouchers WHERE voucher_number = ?').get(`${prefix}${String(seq).padStart(4, '0')}`)
  ) {
    seq++;
  }
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

// 1. Get all committees with summaries
committeesRouter.get('/', (_req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const rows = db.prepare('SELECT * FROM committees ORDER BY id DESC').all() as Array<any>;
    const committees = rows.map((c) => ({
      id: c.id,
      committeeNumber: c.committee_number,
      committeeName: c.committee_name,
      dailyInstallment: Number(c.daily_installment || 0),
      startDate: c.start_date,
      totalCommitteeAmount: Number(c.total_committee_amount || 0),
      expectedDurationDays: Number(c.expected_duration_days || 0),
      expectedReceivingDate: c.expected_receiving_date || '',
      description: c.description || '',
      paymentAccountId: c.payment_account_id,
      paymentAccountName: c.payment_account_name || '',
      totalDeposited: Number(c.total_deposited || 0),
      totalReceived: Number(c.total_received || 0),
      netCashFlow: Number(c.total_received || 0) - Number(c.total_deposited || 0),
      status: c.status || 'Active',
      createdAt: c.created_at,
    }));

    // Calculate dashboard aggregate stats
    const totalActive = committees.filter((c) => c.status === 'Active').length;
    const totalDailyInstallment = committees.filter((c) => c.status === 'Active').reduce((sum, c) => sum + c.dailyInstallment, 0);
    const totalDeposited = committees.reduce((sum, c) => sum + c.totalDeposited, 0);
    const totalReceived = committees.reduce((sum, c) => sum + c.totalReceived, 0);

    // Today's payment status (whether payment was made today for active committees)
    const today = getPakistanDateISO();
    const todayPayments = db
      .prepare(
        `SELECT DISTINCT committee_id FROM committee_transactions WHERE transaction_type = 'payment' AND transaction_date = ?`
      )
      .all(today) as Array<{ committee_id: number }>;
    const paidCommitteeIds = new Set(todayPayments.map((p) => p.committee_id));
    const activeCommitteesList = committees.filter((c) => c.status === 'Active');
    const todayPaidCount = activeCommitteesList.filter((c) => paidCommitteeIds.has(c.id)).length;
    const todayPaymentStatus = `${todayPaidCount} / ${activeCommitteesList.length} Paid Today`;

    res.json({
      success: true,
      committees,
      summary: {
        totalActive,
        totalDailyInstallment,
        totalDeposited,
        totalReceived,
        todayPaymentStatus,
      },
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// 2. Add New Committee
committeesRouter.post('/', (req: Request, res: Response) => {
  try {
    triggerPreChangeBackupIfEnabled('add_committee');
    const {
      committeeNumber,
      committeeName,
      dailyInstallment,
      startDate,
      totalCommitteeAmount,
      expectedDurationDays,
      expectedReceivingDate,
      description,
      paymentAccountId,
      paymentAccountName,
    } = req.body;

    if (!committeeNumber || !committeeName || !dailyInstallment || !startDate) {
      return res.status(400).json({ success: false, error: 'Committee number, name, daily installment and start date are required.' });
    }

    const db = getDatabase();
    const existing = db.prepare('SELECT id FROM committees WHERE committee_number = ?').get(committeeNumber);
    if (existing) {
      return res.status(400).json({ success: false, error: `Committee number ${committeeNumber} already exists.` });
    }

    const stmt = db.prepare(`
      INSERT INTO committees (
        committee_number, committee_name, daily_installment, start_date,
        total_committee_amount, expected_duration_days, expected_receiving_date,
        description, payment_account_id, payment_account_name, total_deposited, total_received, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'Active')
    `);

    const result = stmt.run(
      committeeNumber.trim(),
      committeeName.trim(),
      Number(dailyInstallment),
      startDate,
      Number(totalCommitteeAmount || 0),
      Number(expectedDurationDays || 0),
      expectedReceivingDate || '',
      description || '',
      paymentAccountId ? Number(paymentAccountId) : null,
      paymentAccountName || '',
    );

    res.json({ success: true, committeeId: result.lastInsertRowid });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// 3. Record Daily Payment Entry (Supports single or multiple committees)
committeesRouter.post('/payment', (req: Request, res: Response) => {
  try {
    triggerPreChangeBackupIfEnabled('committee_payment');
    const { committeeIds, paymentDate, paymentAccountId, paymentAccountName, remarks, allowDuplicate } = req.body;

    if (!Array.isArray(committeeIds) || committeeIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Select at least one committee for payment.' });
    }
    const dateStr = paymentDate || getPakistanDateISO();
    const db = getDatabase();

    // Check duplicate if not allowed
    if (!allowDuplicate) {
      const placeholders = committeeIds.map(() => '?').join(',');
      const dup = db
        .prepare(
          `SELECT committee_id FROM committee_transactions WHERE transaction_type = 'payment' AND transaction_date = ? AND committee_id IN (${placeholders})`
        )
        .get(dateStr, ...committeeIds) as { committee_id: number } | undefined;
      if (dup) {
        return res.status(400).json({
          success: false,
          error: `Payment already recorded today (${dateStr}) for committee ID ${dup.committee_id}. Use allowDuplicate=true if intended.`,
        });
      }
    }

    // Get Committee Payable account (2150) & Cash/Bank account
    const cpAcc = db.prepare("SELECT id, account_name FROM accounts WHERE account_code = '2150' LIMIT 1").get() as { id: number; account_name: string } | undefined;
    if (!cpAcc) {
      return res.status(500).json({ success: false, error: 'Committee Payable account (2150) not found in Chart of Accounts.' });
    }

    // Calculate total amount for all selected committees
    let totalAmount = 0;
    const committeeInstallments: Array<{ id: number; name: string; amount: number }> = [];

    for (const cid of committeeIds) {
      const comm = db.prepare('SELECT * FROM committees WHERE id = ?').get(cid) as any;
      if (!comm) {
        return res.status(400).json({ success: false, error: `Committee ID ${cid} not found.` });
      }
      const amt = Number(comm.daily_installment || 0);
      totalAmount += amt;
      committeeInstallments.push({ id: comm.id, name: comm.committee_name, amount: amt });
    }

    totalAmount = round2(totalAmount);
    if (totalAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Total payment amount must be greater than zero.' });
    }

    // Resolve cash/bank account
    let cashAccountId = paymentAccountId ? Number(paymentAccountId) : null;
    let cashAccountName = paymentAccountName || '';
    if (!cashAccountId) {
      const defaultCash = db.prepare("SELECT id, account_name FROM accounts WHERE account_group = 'Cash in Hand' LIMIT 1").get() as { id: number; account_name: string } | undefined;
      if (!defaultCash) {
        return res.status(500).json({ success: false, error: 'Default Cash in Hand account not found.' });
      }
      cashAccountId = defaultCash.id;
      cashAccountName = defaultCash.account_name;
    }

    // Create Payment Voucher (CPV)
    const voucherNumber = getNextVoucherNumber('CPV');
    const voucherStmt = db.prepare(`
      INSERT INTO accounting_vouchers (
        voucher_number, voucher_type, voucher_date, reference_number, narration,
        total_debit, total_credit, status, approval_status, created_by, created_at, updated_at
      ) VALUES (?, 'CPV', ?, ?, ?, ?, ?, 'Posted', 'Approved', 'Super Admin', datetime('now'), datetime('now'))
    `);

    const narration = `Committee Daily Payment Installment for ${committeeInstallments.map((c) => `${c.name} (${c.amount})`).join(', ')}. ${remarks || ''}`;
    const vRes = voucherStmt.run(voucherNumber, dateStr, '', narration, totalAmount, totalAmount);
    const voucherId = Number(vRes.lastInsertRowid);

    // Voucher lines: Debit Committee Payable (2150), Credit Cash/Bank
    const lineStmt = db.prepare(`
      INSERT INTO accounting_voucher_lines (
        voucher_id, account_id, account_code, account_name, ledger_type, debit_amount, credit_amount, description, line_order
      ) VALUES (?, ?, ?, ?, 'general', ?, ?, ?, ?)
    `);

    lineStmt.run(voucherId, cpAcc.id, '2150', cpAcc.account_name, totalAmount, 0, narration, 1);
    lineStmt.run(voucherId, cashAccountId, '', cashAccountName, 0, totalAmount, narration, 2);

    // Record individual committee transactions and update total_deposited
    const commTxStmt = db.prepare(`
      INSERT INTO committee_transactions (
        committee_id, transaction_type, transaction_date, amount, account_id, account_name, voucher_id, voucher_number, remarks
      ) VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateDepStmt = db.prepare(`
      UPDATE committees SET total_deposited = total_deposited + ?, updated_at = datetime('now') WHERE id = ?
    `);

    for (const item of committeeInstallments) {
      commTxStmt.run(
        item.id,
        dateStr,
        item.amount,
        cashAccountId,
        cashAccountName,
        voucherId,
        voucherNumber,
        remarks || `Daily Installment Payment`
      );
      updateDepStmt.run(item.amount, item.id);
    }

    res.json({ success: true, voucherNumber, voucherId, totalAmount });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// 4. Record Committee Receiving Entry
committeesRouter.post('/receive', (req: Request, res: Response) => {
  try {
    triggerPreChangeBackupIfEnabled('committee_receive');
    const { committeeId, amount, receivingDate, paymentAccountId, paymentAccountName, remarks } = req.body;

    if (!committeeId || !amount || Number(amount) <= 0) {
      return res.status(400).json({ success: false, error: 'Committee ID and valid amount are required.' });
    }

    const dateStr = receivingDate || getPakistanDateISO();
    const recvAmount = round2(Number(amount));
    const db = getDatabase();

    const comm = db.prepare('SELECT * FROM committees WHERE id = ?').get(committeeId) as any;
    if (!comm) {
      return res.status(400).json({ success: false, error: `Committee ID ${committeeId} not found.` });
    }

    // Get Committee Receivable account (1160)
    const crAcc = db.prepare("SELECT id, account_name FROM accounts WHERE account_code = '1160' LIMIT 1").get() as { id: number; account_name: string } | undefined;
    if (!crAcc) {
      return res.status(500).json({ success: false, error: 'Committee Receivable account (1160) not found in Chart of Accounts.' });
    }

    // Resolve cash/bank account
    let cashAccountId = paymentAccountId ? Number(paymentAccountId) : null;
    let cashAccountName = paymentAccountName || '';
    if (!cashAccountId) {
      const defaultCash = db.prepare("SELECT id, account_name FROM accounts WHERE account_group = 'Cash in Hand' LIMIT 1").get() as { id: number; account_name: string } | undefined;
      if (!defaultCash) {
        return res.status(500).json({ success: false, error: 'Default Cash in Hand account not found.' });
      }
      cashAccountId = defaultCash.id;
      cashAccountName = defaultCash.account_name;
    }

    // Create Receipt Voucher (CRV)
    const voucherNumber = getNextVoucherNumber('CRV');
    const voucherStmt = db.prepare(`
      INSERT INTO accounting_vouchers (
        voucher_number, voucher_type, voucher_date, reference_number, narration,
        total_debit, total_credit, status, approval_status, created_by, created_at, updated_at
      ) VALUES (?, 'CRV', ?, ?, ?, ?, ?, 'Posted', 'Approved', 'Super Admin', datetime('now'), datetime('now))
    `);

    const narration = `Committee Amount Received for ${comm.committee_name} (${comm.committee_number}). ${remarks || ''}`;
    const vRes = voucherStmt.run(voucherNumber, dateStr, '', narration, recvAmount, recvAmount);
    const voucherId = Number(vRes.lastInsertRowid);

    // Voucher lines: Debit Cash/Bank, Credit Committee Receivable (1160)
    const lineStmt = db.prepare(`
      INSERT INTO accounting_voucher_lines (
        voucher_id, account_id, account_code, account_name, ledger_type, debit_amount, credit_amount, description, line_order
      ) VALUES (?, ?, ?, ?, 'general', ?, ?, ?, ?)
    `);

    lineStmt.run(voucherId, cashAccountId, '', cashAccountName, recvAmount, 0, narration, 1);
    lineStmt.run(voucherId, crAcc.id, '1160', crAcc.account_name, 0, recvAmount, narration, 2);

    // Record transaction and update committee total_received
    db.prepare(`
      INSERT INTO committee_transactions (
        committee_id, transaction_type, transaction_date, amount, account_id, account_name, voucher_id, voucher_number, remarks
      ) VALUES (?, 'receiving', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      comm.id,
      dateStr,
      recvAmount,
      cashAccountId,
      cashAccountName,
      voucherId,
      voucherNumber,
      remarks || 'Committee Amount Received'
    );

    db.prepare(`
      UPDATE committees SET total_received = total_received + ?, status = 'Received', updated_at = datetime('now') WHERE id = ?
    `).run(recvAmount, comm.id);

    res.json({ success: true, voucherNumber, voucherId, amount: recvAmount });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: errorMsg });
  }
});

// 5. Get Committee Date-wise Ledger
committeesRouter.get('/:id/ledger', (req: Request, res: Response) => {
  try {
    const committeeId = Number(req.params.id);
    const db = getDatabase();

    const comm = db.prepare('SELECT * FROM committees WHERE id = ?').get(committeeId) as any;
    if (!comm) {
      return res.status(404).json({ success: false, error: 'Committee not found.' });
    }

    const txs = db
      .prepare(
        'SELECT * FROM committee_transactions WHERE committee_id = ? ORDER BY transaction_date ASC, id ASC'
      )
      .all(committeeId) as Array<any>;

    let runningBalance = 0;
    let totalPaid = 0;
    let totalReceived = 0;

    const ledgerRows = txs.map((tx) => {
      const amt = Number(tx.amount || 0);
      const isPayment = tx.transaction_type === 'payment';
      const isReceiving = tx.transaction_type === 'receiving';

      if (isPayment) {
        totalPaid += amt;
        runningBalance += amt; // accumulated installments paid (deposit)
      } else if (isReceiving) {
        totalReceived += amt;
        runningBalance -= amt; // committee received reduces net balance owed
      }

      return {
        id: tx.id,
        date: tx.transaction_date,
        type: tx.transaction_type,
        description: tx.remarks || (isPayment ? 'Daily Installment Payment' : isReceiving ? 'Committee Amount Received' : 'Opening Balance'),
        payment: isPayment ? amt : 0,
        received: isReceiving ? amt : 0,
        balance: runningBalance,
        voucherNumber: tx.voucher_number || '',
        voucherId: tx.voucher_id || null,
        accountName: tx.account_name || '',
      };
    });

    res.json({
      success: true,
      committee: {
        id: comm.id,
        committeeNumber: comm.committee_number,
        committeeName: comm.committee_name,
        dailyInstallment: Number(comm.daily_installment || 0),
        startDate: comm.start_date,
        totalDeposited: Number(comm.total_deposited || 0),
        totalReceived: Number(comm.total_received || 0),
        netCashFlow: Number(comm.total_received || 0) - Number(comm.total_deposited || 0),
        status: comm.status || 'Active',
      },
      ledger: ledgerRows,
      summary: {
        totalInstallmentsPaid: totalPaid,
        totalAmountReceived: totalReceived,
        netBalance: runningBalance,
      },
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: errorMsg });
  }
});
