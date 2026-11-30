import { useEffect, useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import type { AuthUserDTO } from '../../domain/types.ts';
import { formatMogadishuTime, formatQty, formatUSD, toCents } from '../../domain/rules.ts';
import { apiRequest } from '../../lib/api.ts';

interface ErpFinanceProps {
  section: 'customers' | 'payments' | 'expenses' | 'accounting' | 'reports' | 'admin';
  authUser: AuthUserDTO;
}

export function ErpFinanceAndAdmin({ section, authUser }: ErpFinanceProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Customers & Credit
  const [customers, setCustomers] = useState<Array<Record<string, unknown>>>([]);
  const [payForm, setPayForm] = useState({ customerId: 'cust-barwaaqo', method: 'ZAAD' as 'CASH' | 'ZAAD', amountUsd: '', reference: '' });
  const [newCust, setNewCust] = useState({ name: '', phone: '', address: '', limitUsd: '5000', termsDays: '30' });

  // Payments & Reconciliation
  const [payments, setPayments] = useState<Array<Record<string, unknown>>>([]);
  const [refunds, setRefunds] = useState<Array<Record<string, unknown>>>([]);

  // Expenses
  const [expCats, setExpCats] = useState<Array<{ id: string; name: string }>>([]);
  const [expenses, setExpenses] = useState<Array<Record<string, unknown>>>([]);
  const [expForm, setExpForm] = useState({ categoryId: 'expcat-fuel', vendorName: '', method: 'CASH' as 'CASH' | 'ZAAD', amountUsd: '', notes: '' });

  // Accounting
  const [accounts, setAccounts] = useState<Array<Record<string, unknown>>>([]);
  const [journals, setJournals] = useState<Array<Record<string, unknown>>>([]);
  const [trialBalance, setTrialBalance] = useState<Array<Record<string, unknown>>>([]);
  const [manJournal, setManJournal] = useState({ desc: '', debitAcc: 'acc-6000', creditAcc: 'acc-1000', amountUsd: '' });

  // Reports
  const [reportData, setReportData] = useState<Record<string, unknown> | null>(null);
  const [reportTab, setReportTab] = useState<'summary' | 'products' | 'valuation' | 'low_stock' | 'aging' | 'pnl'>('summary');

  // Admin & Audit
  const [adminData, setAdminData] = useState<Record<string, unknown> | null>(null);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);

  async function loadSection() {
    setLoading(true);
    setError(null);
    try {
      if (section === 'customers') {
        const res = await apiRequest<{ customers: Array<Record<string, unknown>> }>('/api/erp/customers');
        setCustomers(res.customers);
      } else if (section === 'payments') {
        const res = await apiRequest<{ payments: Array<Record<string, unknown>>; refunds: Array<Record<string, unknown>> }>('/api/erp/payments');
        setPayments(res.payments);
        setRefunds(res.refunds);
      } else if (section === 'expenses') {
        const res = await apiRequest<{ categories: typeof expCats; expenses: Array<Record<string, unknown>> }>('/api/erp/expenses');
        setExpCats(res.categories);
        setExpenses(res.expenses);
      } else if (section === 'accounting') {
        const res = await apiRequest<{ accounts: Array<Record<string, unknown>>; journals: Array<Record<string, unknown>>; trialBalance: Array<Record<string, unknown>> }>('/api/erp/accounting');
        setAccounts(res.accounts);
        setJournals(res.journals);
        setTrialBalance(res.trialBalance);
      } else if (section === 'reports') {
        const res = await apiRequest<Record<string, unknown>>('/api/erp/dashboard');
        setReportData(res);
      } else if (section === 'admin') {
        const [admRes, audRes] = await Promise.all([
          apiRequest<Record<string, unknown>>('/api/erp/admin').catch(() => null),
          apiRequest<{ logs: Array<Record<string, unknown>> }>('/api/erp/audit').catch(() => ({ logs: [] })),
        ]);
        setAdminData(admRes);
        setAuditLogs(audRes.logs);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setNotice(null);
    loadSection();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  async function handleRecordCustPayment(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest(`/api/erp/customers/${payForm.customerId}/payments`, {
        method: 'POST',
        body: JSON.stringify({
          method: payForm.method,
          amountCents: toCents(payForm.amountUsd),
          reference: payForm.reference,
        }),
      });
      setNotice('Customer payment recorded in ledger & posted to General Ledger.');
      setPayForm((f) => ({ ...f, amountUsd: '', reference: '' }));
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCreateCustomer(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/erp/customers', {
        method: 'POST',
        body: JSON.stringify({
          name: newCust.name,
          phone: newCust.phone,
          address: newCust.address,
          creditLimitCents: toCents(newCust.limitUsd),
          paymentTermsDays: Number(newCust.termsDays) || 30,
        }),
      });
      setNotice('Credit customer account created.');
      setNewCust({ name: '', phone: '', address: '', limitUsd: '5000', termsDays: '30' });
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleReconcilePayment(id: string) {
    setError(null);
    try {
      await apiRequest(`/api/erp/payments/${id}/reconcile`, { method: 'POST' });
      setNotice('Payment marked reconciled.');
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCreateExpense(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/erp/expenses', {
        method: 'POST',
        body: JSON.stringify({
          categoryId: expForm.categoryId,
          vendorName: expForm.vendorName,
          paymentMethod: expForm.method,
          amountCents: toCents(expForm.amountUsd),
          expenseDate: new Date().toISOString().slice(0, 10),
          notes: expForm.notes,
          submitImmediately: true,
        }),
      });
      setNotice('Expense submitted for approval.');
      setExpForm((f) => ({ ...f, vendorName: '', amountUsd: '', notes: '' }));
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleExpenseTransition(id: string, status: string) {
    setError(null);
    try {
      await apiRequest(`/api/erp/expenses/${id}/transition`, {
        method: 'POST',
        body: JSON.stringify({ status }),
      });
      setNotice(`Expense transitioned to ${status.toUpperCase()}.`);
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handlePostManualJournal(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const amt = toCents(manJournal.amountUsd);
      await apiRequest('/api/erp/accounting/journals', {
        method: 'POST',
        body: JSON.stringify({
          description: manJournal.desc,
          lines: [
            { accountId: manJournal.debitAcc, debitCents: amt, creditCents: 0, memo: manJournal.desc },
            { accountId: manJournal.creditAcc, debitCents: 0, creditCents: amt, memo: manJournal.desc },
          ],
        }),
      });
      setNotice('Balanced manual journal entry posted.');
      setManJournal((j) => ({ ...j, desc: '', amountUsd: '' }));
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleReverseJournal(id: string) {
    setError(null);
    try {
      await apiRequest(`/api/erp/accounting/journals/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'ERP accounting correction reversal' }),
      });
      setNotice('Equal-and-opposite reversal journal posted.');
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function exportCsv(filename: string, headers: string[], rows: Array<Array<string | number>>) {
    const csv = [headers.join(','), ...rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (loading) return <div className="p-8 text-sm text-slate-500">Loading financial records...</div>;

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}
      {notice && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>
      )}

      {/* CUSTOMERS & RECEIVABLES */}
      {section === 'customers' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <form onSubmit={handleRecordCustPayment} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
              <h2 className="text-base font-bold text-slate-900">Collect Customer Receivable Payment</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <select value={payForm.customerId} onChange={(e) => setPayForm({ ...payForm, customerId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                  {customers.map((c) => (
                    <option key={String(c.id)} value={String(c.id)}>
                      {String(c.name)} (Bal: {formatUSD(Number(c.outstandingCents))})
                    </option>
                  ))}
                </select>
                <select value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value as 'CASH' | 'ZAAD' })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                  <option value="ZAAD">ZAAD</option>
                  <option value="CASH">Cash</option>
                </select>
                <input required type="number" step="0.01" min="0.01" placeholder="Amount (USD)" value={payForm.amountUsd} onChange={(e) => setPayForm({ ...payForm, amountUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input placeholder="Payment Reference" value={payForm.reference} onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              </div>
              <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white">Post Customer Payment</button>
            </form>

            <form onSubmit={handleCreateCustomer} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
              <h2 className="text-base font-bold text-slate-900">Add Contractor / Credit Account</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input required placeholder="Company / Customer Name" value={newCust.name} onChange={(e) => setNewCust({ ...newCust, name: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
                <input required placeholder="Phone" value={newCust.phone} onChange={(e) => setNewCust({ ...newCust, phone: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input required type="number" min="0" placeholder="Credit Limit (USD)" value={newCust.limitUsd} onChange={(e) => setNewCust({ ...newCust, limitUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input required type="number" min="0" placeholder="Terms (Days)" value={newCust.termsDays} onChange={(e) => setNewCust({ ...newCust, termsDays: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              </div>
              <button type="submit" className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white">Create Customer Account</button>
            </form>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Customer</th>
                  <th className="px-4 py-3 font-semibold">Phone</th>
                  <th className="px-4 py-3 font-semibold text-right">Credit Limit</th>
                  <th className="px-4 py-3 font-semibold text-right">Outstanding AR</th>
                  <th className="px-4 py-3 font-semibold text-right">Available Credit</th>
                  <th className="px-4 py-3 font-semibold">Terms</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {customers.map((c) => (
                  <tr key={String(c.id)}>
                    <td className="px-4 py-3 font-semibold text-slate-900">{String(c.name)}</td>
                    <td className="px-4 py-3 font-mono text-slate-600">{String(c.phone)}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">{formatUSD(Number(c.credit_limit_cents))}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold text-amber-700">{formatUSD(Number(c.outstandingCents))}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums font-bold text-emerald-700">{formatUSD(Number(c.creditAvailableCents))}</td>
                    <td className="px-4 py-3 text-slate-600">Net {String(c.payment_terms_days)} days</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* PAYMENTS & ZAAD RECONCILIATION */}
      {section === 'payments' && (
        <div className="space-y-6">
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3 font-bold text-sm text-slate-900">Payments & Provider Settlement Reconciliation</div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Ref</th>
                  <th className="px-4 py-3 font-semibold">Channel / Method</th>
                  <th className="px-4 py-3 font-semibold">Source Doc</th>
                  <th className="px-4 py-3 font-semibold">Provider Tx</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold text-right">Amount</th>
                  <th className="px-4 py-3 font-semibold text-right">Reconciliation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {payments.map((p) => (
                  <tr key={String(p.id)}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{String(p.payment_ref)}</td>
                    <td className="px-4 py-2.5">{String(p.channel)} · {String(p.method)}</td>
                    <td className="px-4 py-2.5 font-mono">{String(p.order_number || p.sale_number || p.customer_name || '—')}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{String(p.provider_tx_id || '—')}</td>
                    <td className="px-4 py-2.5 uppercase font-semibold">{String(p.status)}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold">{formatUSD(Number(p.amount_cents))}</td>
                    <td className="px-4 py-2.5 text-right">
                      {Number(p.provider_settled) === 1 ? (
                        <span className="text-emerald-700 font-semibold">Matched</span>
                      ) : (
                        <button type="button" onClick={() => handleReconcilePayment(String(p.id))} className="rounded bg-blue-700 px-2.5 py-1 text-white font-semibold">
                          Mark Settled
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {refunds.length > 0 && (
            <div className="rounded-lg border border-slate-200 bg-white p-5">
              <h3 className="text-sm font-bold text-slate-900 mb-3">Separate Refund Records</h3>
              <ul className="divide-y divide-slate-100 text-xs">
                {refunds.map((rf) => (
                  <li key={String(rf.id)} className="py-2 flex justify-between">
                    <span><strong className="font-mono">{String(rf.refund_number)}</strong> · {String(rf.method)} · {String(rf.reason)}</span>
                    <span className="font-mono font-semibold tabular-nums">{formatUSD(Number(rf.amount_cents))}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* EXPENSES */}
      {section === 'expenses' && (
        <div className="space-y-6">
          <form onSubmit={handleCreateExpense} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-base font-bold text-slate-900">Record & Submit Business Expense</h2>
            <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
              <select value={expForm.categoryId} onChange={(e) => setExpForm({ ...expForm, categoryId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {expCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <input required placeholder="Vendor / Payee" value={expForm.vendorName} onChange={(e) => setExpForm({ ...expForm, vendorName: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
              <select value={expForm.method} onChange={(e) => setExpForm({ ...expForm, method: e.target.value as 'CASH' | 'ZAAD' })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                <option value="CASH">Cash</option>
                <option value="ZAAD">ZAAD</option>
              </select>
              <input required type="number" step="0.01" min="0.01" placeholder="Amount USD" value={expForm.amountUsd} onChange={(e) => setExpForm({ ...expForm, amountUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              <input placeholder="Note" value={expForm.notes} onChange={(e) => setExpForm({ ...expForm, notes: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
            </div>
            <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white">Submit Expense</button>
          </form>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Expense #</th>
                  <th className="px-4 py-3 font-semibold">Category</th>
                  <th className="px-4 py-3 font-semibold">Vendor</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold text-right">Amount</th>
                  <th className="px-4 py-3 font-semibold text-right">Workflow Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {expenses.map((ex) => (
                  <tr key={String(ex.id)}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{String(ex.expense_number)}</td>
                    <td className="px-4 py-2.5">{String(ex.category_name)}</td>
                    <td className="px-4 py-2.5">{String(ex.vendor_name)}</td>
                    <td className="px-4 py-2.5 uppercase font-semibold text-blue-700">{String(ex.status)}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold">{formatUSD(Number(ex.amount_cents))}</td>
                    <td className="px-4 py-2.5 text-right space-x-1.5">
                      {ex.status === 'submitted' && (
                        <>
                          <button type="button" onClick={() => handleExpenseTransition(String(ex.id), 'approved')} className="rounded bg-blue-700 px-2.5 py-1 text-white font-semibold">Approve</button>
                          <button type="button" onClick={() => handleExpenseTransition(String(ex.id), 'rejected')} className="rounded border border-red-300 px-2.5 py-1 text-red-700">Reject</button>
                        </>
                      )}
                      {ex.status === 'approved' && (
                        <button type="button" onClick={() => handleExpenseTransition(String(ex.id), 'posted')} className="rounded bg-emerald-700 px-2.5 py-1 text-white font-semibold">Post to GL</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ACCOUNTING */}
      {section === 'accounting' && (
        <div className="space-y-6">
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3 flex items-center justify-between">
              <span className="font-bold text-sm text-slate-900">Trial Balance (Double-Entry General Ledger)</span>
              <span className="font-mono text-xs text-emerald-700 font-semibold">
                Debits = {formatUSD(trialBalance.reduce((s, r) => s + Number(r.total_debit_cents), 0))} | Credits = {formatUSD(trialBalance.reduce((s, r) => s + Number(r.total_credit_cents), 0))}
              </span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Code</th>
                  <th className="px-4 py-2.5 font-semibold">Account</th>
                  <th className="px-4 py-2.5 font-semibold">Type</th>
                  <th className="px-4 py-2.5 font-semibold text-right">Total Debit</th>
                  <th className="px-4 py-2.5 font-semibold text-right">Total Credit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {trialBalance.map((a) => (
                  <tr key={String(a.id)}>
                    <td className="px-4 py-2 font-mono">{String(a.code)}</td>
                    <td className="px-4 py-2 font-medium text-slate-900">{String(a.name)}</td>
                    <td className="px-4 py-2 text-slate-500">{String(a.account_type)}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{formatUSD(Number(a.total_debit_cents))}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{formatUSD(Number(a.total_credit_cents))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {authUser.permissions.includes('accounting.journals.post') && (
            <form onSubmit={handlePostManualJournal} className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
              <h2 className="text-sm font-bold text-slate-900">Post Balanced Manual Journal Entry</h2>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <input required placeholder="Description" value={manJournal.desc} onChange={(e) => setManJournal({ ...manJournal, desc: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
                <select value={manJournal.debitAcc} onChange={(e) => setManJournal({ ...manJournal, debitAcc: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                  {accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>DR: {String(a.code)} {String(a.name)}</option>)}
                </select>
                <select value={manJournal.creditAcc} onChange={(e) => setManJournal({ ...manJournal, creditAcc: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                  {accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>CR: {String(a.code)} {String(a.name)}</option>)}
                </select>
                <input required type="number" step="0.01" min="0.01" placeholder="Amount USD" value={manJournal.amountUsd} onChange={(e) => setManJournal({ ...manJournal, amountUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              </div>
              <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white">Post Journal</button>
            </form>
          )}

          <div className="space-y-3">
            <h3 className="text-sm font-bold text-slate-900">Posted Immutable Journal Entries</h3>
            {journals.map((je) => (
              <div key={String(je.id)} className="rounded-lg border border-slate-200 bg-white p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2 mb-2">
                  <div>
                    <span className="font-mono font-bold text-slate-900 mr-2">{String(je.entry_number)}</span>
                    <span className="text-slate-700 font-medium">{String(je.description)}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-slate-500">{formatMogadishuTime(String(je.posted_at))}</span>
                    {Number(je.is_reversal) === 0 && authUser.permissions.includes('accounting.journals.post') && (
                      <button type="button" onClick={() => handleReverseJournal(String(je.id))} className="text-xs font-semibold text-amber-700 hover:underline">
                        Post Reversal
                      </button>
                    )}
                  </div>
                </div>
                <div className="space-y-1">
                  {(je.lines as Array<Record<string, unknown>>).map((ln) => (
                    <div key={String(ln.id)} className="grid grid-cols-12 text-slate-600">
                      <span className="col-span-6 font-mono">{String(ln.account_code)} {String(ln.account_name)}</span>
                      <span className="col-span-3 text-right font-mono tabular-nums">{Number(ln.debit_cents) > 0 ? `DR ${formatUSD(Number(ln.debit_cents))}` : ''}</span>
                      <span className="col-span-3 text-right font-mono tabular-nums">{Number(ln.credit_cents) > 0 ? `CR ${formatUSD(Number(ln.credit_cents))}` : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* REPORTS */}
      {section === 'reports' && reportData && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5 rounded-md bg-slate-200/70 p-1">
              {([
                ['summary', 'Sales & P&L Summary'],
                ['products', 'Sales by Product & Gross Profit'],
                ['valuation', 'Inventory Valuation'],
                ['low_stock', 'Low Stock Alerts'],
                ['aging', 'Receivables Aging'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setReportTab(key)}
                  className={`rounded px-3 py-1.5 text-xs font-semibold ${reportTab === key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                const rows = (reportData.inventoryValuation as Array<Record<string, unknown>>).map((r) => [
                  String(r.location_name),
                  String(r.sku),
                  String(r.product_name),
                  formatQty(Number(r.quantity_on_hand_milli)),
                  formatQty(Number(r.quantity_reserved_milli)),
                  formatQty(Number(r.available_milli)),
                  (Number(r.value_cents) / 100).toFixed(2),
                ]);
                exportCsv('mbm-inventory-valuation.csv', ['Location', 'SKU', 'Product', 'OnHand', 'Reserved', 'Available', 'ValueUSD'], rows);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </button>
          </div>

          {reportTab === 'summary' && (
            <div className="rounded-lg border border-slate-200 bg-white p-6">
              <h2 className="text-base font-bold text-slate-900 mb-4">Profit & Loss Statement (Posted Records Only)</h2>
              {(() => {
                const k = reportData.kpis as Record<string, number>;
                return (
                  <dl className="max-w-lg space-y-2.5 text-sm">
                    <div className="flex justify-between"><dt className="text-slate-600">Gross Posted Sales</dt><dd className="font-mono tabular-nums">{formatUSD(k.grossSalesCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-slate-600">Discounts & Returns</dt><dd className="font-mono tabular-nums text-red-600">-{formatUSD(k.discountsCents + k.returnsCents)}</dd></div>
                    <div className="flex justify-between font-semibold border-t border-slate-100 pt-2"><dt>Net Sales Revenue</dt><dd className="font-mono tabular-nums">{formatUSD(k.netSalesCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-slate-600">Cost of Goods Sold (Weighted Avg)</dt><dd className="font-mono tabular-nums text-red-600">-{formatUSD(k.cogsCents)}</dd></div>
                    <div className="flex justify-between font-bold border-t border-slate-200 pt-2"><dt>Gross Profit</dt><dd className="font-mono tabular-nums text-emerald-700">{formatUSD(k.grossProfitCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-slate-600">Posted Operating Expenses</dt><dd className="font-mono tabular-nums text-red-600">-{formatUSD(k.expensesCents)}</dd></div>
                    <div className="flex justify-between text-base font-bold border-t border-slate-300 pt-2.5"><dt>Net Profit (USD)</dt><dd className="font-mono tabular-nums text-slate-900">{formatUSD(k.netProfitCents)}</dd></div>
                  </dl>
                );
              })()}
            </div>
          )}

          {reportTab === 'products' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">SKU</th>
                    <th className="px-4 py-3 font-semibold">Product</th>
                    <th className="px-4 py-3 font-semibold text-right">Base Units Sold</th>
                    <th className="px-4 py-3 font-semibold text-right">Revenue</th>
                    <th className="px-4 py-3 font-semibold text-right">COGS</th>
                    <th className="px-4 py-3 font-semibold text-right">Gross Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(reportData.salesByProduct as Array<Record<string, unknown>>).map((row) => (
                    <tr key={String(row.product_id)}>
                      <td className="px-4 py-2.5 font-mono">{String(row.sku)}</td>
                      <td className="px-4 py-2.5 font-medium">{String(row.product_name)}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatQty(Number(row.base_qty_milli))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatUSD(Number(row.revenue_cents))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatUSD(Number(row.cogs_cents))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold text-emerald-700">
                        {formatUSD(Number(row.revenue_cents) - Number(row.cogs_cents))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {reportTab === 'valuation' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Location</th>
                    <th className="px-4 py-3 font-semibold">SKU</th>
                    <th className="px-4 py-3 font-semibold">Product</th>
                    <th className="px-4 py-3 font-semibold text-right">On Hand</th>
                    <th className="px-4 py-3 font-semibold text-right">Available</th>
                    <th className="px-4 py-3 font-semibold text-right">Inventory Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(reportData.inventoryValuation as Array<Record<string, unknown>>).map((r, i) => (
                    <tr key={i}>
                      <td className="px-4 py-2 text-slate-600">{String(r.location_name)}</td>
                      <td className="px-4 py-2 font-mono">{String(r.sku)}</td>
                      <td className="px-4 py-2 font-medium">{String(r.product_name)}</td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums">{formatQty(Number(r.quantity_on_hand_milli))}</td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums">{formatQty(Number(r.available_milli))}</td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums font-semibold">{formatUSD(Number(r.value_cents))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {reportTab === 'low_stock' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">SKU</th>
                    <th className="px-4 py-3 font-semibold">Product</th>
                    <th className="px-4 py-3 font-semibold">Location</th>
                    <th className="px-4 py-3 font-semibold text-right">Available</th>
                    <th className="px-4 py-3 font-semibold text-right">Reorder Level</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(reportData.lowStockRows as Array<Record<string, unknown>>).map((r, i) => (
                    <tr key={i}>
                      <td className="px-4 py-2.5 font-mono">{String(r.sku)}</td>
                      <td className="px-4 py-2.5 font-medium">{String(r.name)}</td>
                      <td className="px-4 py-2.5">{String(r.location_name)}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold text-red-600">{formatQty(Number(r.available_milli))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatQty(Number(r.reorder_level_milli))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {reportTab === 'aging' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Customer</th>
                    <th className="px-4 py-3 font-semibold">Invoice #</th>
                    <th className="px-4 py-3 font-semibold">Aging Bucket</th>
                    <th className="px-4 py-3 font-semibold text-right">Days Past Due</th>
                    <th className="px-4 py-3 font-semibold text-right">Customer Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(reportData.aging as Array<Record<string, unknown>>).map((a, i) => (
                    <tr key={i}>
                      <td className="px-4 py-2.5 font-medium">{String(a.customer_name)}</td>
                      <td className="px-4 py-2.5 font-mono">{String(a.invoice_number)}</td>
                      <td className="px-4 py-2.5 font-mono font-semibold text-amber-700">{String(a.bucket)} days</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{String(a.daysPastDue)}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold">{formatUSD(Number(a.outstandingCents))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ADMIN, SETTINGS & AUDIT LOG */}
      {section === 'admin' && (
        <div className="space-y-6">
          {adminData && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="rounded-lg border border-slate-200 bg-white p-5">
                <h2 className="text-sm font-bold text-slate-900 mb-3">Branches, Locations & ZAAD Config</h2>
                <p className="text-xs text-slate-600 mb-3">
                  ZAAD Integration Mode: <strong className="font-mono uppercase">{String((adminData.zaadConfig as Record<string, unknown>).mode)}</strong> · Merchant ID: <span className="font-mono">{String((adminData.zaadConfig as Record<string, unknown>).merchantId)}</span>
                </p>
                <ul className="divide-y divide-slate-100 text-xs">
                  {(adminData.locations as Array<Record<string, unknown>>).map((l) => (
                    <li key={String(l.id)} className="py-2 flex justify-between">
                      <span className="font-medium text-slate-900">{String(l.name)}</span>
                      <span className="font-mono text-slate-500">{String(l.code)} · {String(l.location_type)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-5">
                <h2 className="text-sm font-bold text-slate-900 mb-3">Staff Accounts & Roles</h2>
                <ul className="divide-y divide-slate-100 text-xs">
                  {(adminData.users as Array<Record<string, unknown>>).map((u) => (
                    <li key={String(u.id)} className="py-2 flex justify-between">
                      <div>
                        <p className="font-medium text-slate-900">{String(u.full_name)}</p>
                        <p className="font-mono text-[11px] text-slate-500">{String(u.email)}</p>
                      </div>
                      <span className="font-semibold text-blue-700">{String(u.role_name)} {Number(u.mfa_enabled) === 1 ? '(Secondary PIN)' : ''}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3 font-bold text-sm text-slate-900">Immutable Audit Trail</div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Timestamp</th>
                  <th className="px-4 py-2.5 font-semibold">Actor</th>
                  <th className="px-4 py-2.5 font-semibold">Action</th>
                  <th className="px-4 py-2.5 font-semibold">Record</th>
                  <th className="px-4 py-2.5 font-semibold">Metadata</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditLogs.map((log) => (
                  <tr key={String(log.id)}>
                    <td className="px-4 py-2 font-mono text-slate-500 whitespace-nowrap">{formatMogadishuTime(String(log.created_at))}</td>
                    <td className="px-4 py-2 font-medium text-slate-900">{String(log.actor_name)}</td>
                    <td className="px-4 py-2 font-mono font-semibold text-blue-700">{String(log.action)}</td>
                    <td className="px-4 py-2 font-mono text-slate-600">{String(log.record_type)}</td>
                    <td className="px-4 py-2 font-mono text-[11px] text-slate-500 max-w-xs truncate">{String(log.after_json || '')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
