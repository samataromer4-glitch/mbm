import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Banknote,
  LogOut,
  Minus,
  Plus,
  Printer,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { AuthUserDTO } from '../domain/types.ts';
import { formatMogadishuTime, formatQty, formatUSD, toCents, toQtyMilli } from '../domain/rules.ts';
import { apiRequest } from '../lib/api.ts';

interface PosTerminalProps {
  authUser: AuthUserDTO;
  onSwitchWorkspace: (mode: 'store' | 'erp') => void;
  onLogout: () => void;
}

interface Terminal {
  id: string;
  code: string;
  name: string;
  branch_id: string;
  branch_name: string;
  stock_location_id: string;
  location_name: string;
}

interface PosSession {
  id: string;
  terminal_id: string;
  branch_id: string;
  stock_location_id: string;
  terminal_code: string;
  terminal_name: string;
  branch_name: string;
  cashier_name: string;
  opening_cash_cents: number;
  cash_in_cents: number;
  cash_out_cents: number;
  expected_cash_cents: number;
  counted_cash_cents?: number | null;
  variance_cents?: number | null;
  opened_at: string;
}

interface PosProduct {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  base_unit: string;
  sale_price_cents: number;
  category_name: string;
  stockByLocation: Record<string, number>;
  alternateUnits: Array<{
    id: string;
    unit_name: string;
    conversion_factor_milli: number;
    sale_price_cents: number;
  }>;
}

interface PosCustomer {
  id: string;
  name: string;
  phone: string;
  credit_limit_cents: number;
  outstanding_cents: number;
}

interface PosCartLine {
  product: PosProduct;
  unitName: string;
  conversionFactorMilli: number;
  unitPriceCents: number;
  qtyMilli: number;
}

interface SaleReceipt {
  id: string;
  sale_number: string;
  branch_name: string;
  branch_address: string;
  branch_phone: string;
  terminal_code: string;
  cashier_name: string;
  customer_name: string | null;
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  paid_cents: number;
  credit_cents: number;
  created_at: string;
  items: Array<{
    product_id: string;
    sku: string;
    product_name: string;
    unit_name: string;
    qty_milli: number;
    unit_price_cents: number;
    line_total_cents: number;
  }>;
  payments: Array<{
    method: string;
    amount_cents: number;
    reference: string | null;
  }>;
}

export function PosTerminal({ authUser, onSwitchWorkspace, onLogout }: PosTerminalProps) {
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [openSessions, setOpenSessions] = useState<PosSession[]>([]);
  const [products, setProducts] = useState<PosProduct[]>([]);
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedTerminalId, setSelectedTerminalId] = useState('');
  const [openingCashUsd, setOpeningCashUsd] = useState('500.00');
  const [activeSession, setActiveSession] = useState<PosSession | null>(null);

  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<PosCartLine[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [discountUsd, setDiscountUsd] = useState('0');
  const [payMode, setPayMode] = useState<'CASH' | 'ZAAD' | 'SPLIT' | 'CREDIT'>('CASH');
  const [splitCashUsd, setSplitCashUsd] = useState('0');
  const [zaadRef, setZaadRef] = useState('');
  const [submittingSale, setSubmittingSale] = useState(false);

  const [receipt, setReceipt] = useState<SaleReceipt | null>(null);
  const [closedSummary, setClosedSummary] = useState<PosSession | null>(null);

  // Cash In/Out & Close Shift Modals
  const [cashMovModal, setCashMovModal] = useState<'in' | 'out' | null>(null);
  const [cashMovUsd, setCashMovUsd] = useState('');
  const [cashMovReason, setCashMovReason] = useState('');

  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [countedCashUsd, setCountedCashUsd] = useState('');
  const [closeNotes, setCloseNotes] = useState('');

  // Return Modal
  const [returnModalOpen, setReturnModalOpen] = useState(false);
  const [recentSales, setRecentSales] = useState<SaleReceipt[]>([]);
  const [returnSaleId, setReturnSaleId] = useState('');
  const [returnProdId, setReturnProdId] = useState('');
  const [returnQty, setReturnQty] = useState('1');
  const [returnDisposition, setReturnDisposition] = useState<'restock' | 'damaged'>('restock');
  const [returnRefundMethod, setReturnRefundMethod] = useState<'CASH' | 'ZAAD' | 'CREDIT_NOTE'>('CASH');
  const [returnReason, setReturnReason] = useState('');
  const [returnStatusMsg, setReturnStatusMsg] = useState<string | null>(null);

  async function loadContext() {
    setLoading(true);
    setError(null);
    try {
      const ctx = await apiRequest<{
        terminals: Terminal[];
        openSessions: PosSession[];
        products: PosProduct[];
        customers: PosCustomer[];
      }>('/api/pos/context');
      setTerminals(ctx.terminals);
      setOpenSessions(ctx.openSessions);
      setProducts(ctx.products);
      setCustomers(ctx.customers);

      if (ctx.terminals.length > 0 && !selectedTerminalId) {
        setSelectedTerminalId(ctx.terminals[0].id);
      }
      if (ctx.openSessions.length > 0) {
        const match = activeSession
          ? ctx.openSessions.find((s) => s.id === activeSession.id) ?? ctx.openSessions[0]
          : ctx.openSessions[0];
        setActiveSession(match);
      } else {
        setActiveSession(null);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadContext();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleOpenSession(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiRequest<{ session: PosSession }>('/api/pos/sessions/open', {
        method: 'POST',
        body: JSON.stringify({
          terminalId: selectedTerminalId,
          openingCashCents: toCents(openingCashUsd || '0'),
        }),
      });
      setClosedSummary(null);
      await loadContext();
      setActiveSession(res.session);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCashMovement(e: FormEvent) {
    e.preventDefault();
    if (!activeSession || !cashMovModal) return;
    setError(null);
    try {
      await apiRequest(`/api/pos/sessions/${activeSession.id}/movement`, {
        method: 'POST',
        body: JSON.stringify({
          direction: cashMovModal,
          amountCents: toCents(cashMovUsd),
          reason: cashMovReason,
        }),
      });
      setCashMovModal(null);
      setCashMovUsd('');
      setCashMovReason('');
      await loadContext();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCloseShift(e: FormEvent) {
    e.preventDefault();
    if (!activeSession) return;
    setError(null);
    try {
      const res = await apiRequest<{ session: PosSession }>(`/api/pos/sessions/${activeSession.id}/close`, {
        method: 'POST',
        body: JSON.stringify({
          countedCashCents: toCents(countedCashUsd),
          notes: closeNotes,
        }),
      });
      setClosedSummary(res.session);
      setCloseModalOpen(false);
      setCountedCashUsd('');
      setCloseNotes('');
      setCart([]);
      await loadContext();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function addItemToCart(p: PosProduct) {
    setCart((prev) => {
      const idx = prev.findIndex((i) => i.product.id === p.id && i.unitName === p.base_unit);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], qtyMilli: next[idx].qtyMilli + 1000 };
        return next;
      }
      return [
        ...prev,
        {
          product: p,
          unitName: p.base_unit,
          conversionFactorMilli: 1000,
          unitPriceCents: p.sale_price_cents,
          qtyMilli: 1000,
        },
      ];
    });
  }

  function changeLineUnit(idx: number, unitName: string) {
    setCart((prev) =>
      prev.map((line, i) => {
        if (i !== idx) return line;
        if (unitName === line.product.base_unit) {
          return {
            ...line,
            unitName,
            conversionFactorMilli: 1000,
            unitPriceCents: line.product.sale_price_cents,
          };
        }
        const alt = line.product.alternateUnits.find((u) => u.unit_name === unitName);
        if (!alt) return line;
        return {
          ...line,
          unitName: alt.unit_name,
          conversionFactorMilli: alt.conversion_factor_milli,
          unitPriceCents: alt.sale_price_cents,
        };
      }),
    );
  }

  const subtotalCents = cart.reduce(
    (s, l) => s + Math.round((l.qtyMilli * l.unitPriceCents) / 1000),
    0,
  );
  let discountCents = 0;
  try {
    discountCents = discountUsd.trim() ? Math.max(0, toCents(discountUsd)) : 0;
  } catch {
    discountCents = 0;
  }
  const totalCents = Math.max(0, subtotalCents - discountCents);

  const selectedCustomer = customers.find((c) => c.id === selectedCustomerId) ?? null;

  async function handleCompleteSale() {
    if (!activeSession || cart.length === 0) return;
    setSubmittingSale(true);
    setError(null);
    try {
      let cashPaidCents = 0;
      let zaadPaidCents = 0;
      let creditCents = 0;

      if (payMode === 'CASH') {
        cashPaidCents = totalCents;
      } else if (payMode === 'ZAAD') {
        zaadPaidCents = totalCents;
      } else if (payMode === 'CREDIT') {
        creditCents = totalCents;
      } else {
        cashPaidCents = Math.min(totalCents, Math.max(0, toCents(splitCashUsd || '0')));
        zaadPaidCents = totalCents - cashPaidCents;
      }

      const res = await apiRequest<{ receipt: SaleReceipt }>('/api/pos/sales', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: activeSession.id,
          customerId: selectedCustomerId || null,
          discountCents,
          cashPaidCents,
          zaadPaidCents,
          zaadReference: zaadRef || undefined,
          creditCents,
          items: cart.map((c) => ({
            productId: c.product.id,
            unitName: c.unitName,
            qtyMilli: c.qtyMilli,
          })),
        }),
      });
      setReceipt(res.receipt);
      setCart([]);
      setDiscountUsd('0');
      setZaadRef('');
      await loadContext();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingSale(false);
    }
  }

  async function openReturnDialog() {
    setReturnModalOpen(true);
    setReturnStatusMsg(null);
    try {
      const res = await apiRequest<{ sales: SaleReceipt[] }>('/api/erp/sales');
      const posOnly = res.sales.filter((s) => s.sale_number.startsWith('POS-'));
      setRecentSales(posOnly);
      if (posOnly.length > 0) {
        setReturnSaleId(posOnly[0].id);
        if (posOnly[0].items.length > 0) {
          setReturnProdId(posOnly[0].items[0].product_id);
        }
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleSubmitReturn(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setReturnStatusMsg(null);
    try {
      const res = await apiRequest<{ returnNumber: string; totalRefundCents: number }>('/api/pos/returns', {
        method: 'POST',
        body: JSON.stringify({
          saleId: returnSaleId,
          disposition: returnDisposition,
          refundMethod: returnRefundMethod,
          reason: returnReason,
          items: [{ productId: returnProdId, qtyMilli: toQtyMilli(returnQty) }],
        }),
      });
      setReturnStatusMsg(`Return ${res.returnNumber} posted (${formatUSD(res.totalRefundCents)} refunded).`);
      setReturnReason('');
      await loadContext();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const filteredProducts = products.filter((p) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.sku.toLowerCase().includes(q) ||
      (p.barcode && p.barcode.includes(q))
    );
  });

  const activeSaleForReturn = recentSales.find((s) => s.id === returnSaleId);

  return (
    <div className="min-h-screen flex flex-col bg-slate-100 text-slate-900">
      {/* Top POS Bar */}
      <header className="no-print flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-white px-6 py-3">
        <div className="flex items-center gap-3">
          <img
            src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
            alt="MBM Maasha Allah Building Materials"
            className="h-9 w-auto rounded object-contain bg-white"
          />
          <span className="text-lg font-bold text-[#0A2E6E] whitespace-nowrap">MBM POS</span>
          <span className="text-slate-300">|</span>
          <span className="text-xs font-medium text-slate-600">
            {authUser.fullName} · {authUser.roleName}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {activeSession && (
            <>
              <button
                type="button"
                onClick={openReturnDialog}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Process Return</span>
              </button>
              <button
                type="button"
                onClick={() => setCashMovModal('in')}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cash In/Out
              </button>
              <button
                type="button"
                onClick={() => {
                  setCountedCashUsd((activeSession.expected_cash_cents / 100).toFixed(2));
                  setCloseModalOpen(true);
                }}
                className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
              >
                Close Shift
              </button>
            </>
          )}
          {authUser.role !== 'cashier' && (
            <button
              type="button"
              onClick={() => onSwitchWorkspace('erp')}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>ERP Console</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onSwitchWorkspace('store')}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Storefront
          </button>
          <button
            type="button"
            onClick={onLogout}
            aria-label="Sign out"
            className="rounded-md border border-slate-300 bg-white p-1.5 text-slate-600 hover:bg-slate-50"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="no-print mx-6 mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {closedSummary && !activeSession && (
        <div className="no-print mx-auto mt-8 w-full max-w-lg rounded-lg border border-emerald-200 bg-white p-6 shadow-xs">
          <h2 className="text-lg font-bold text-slate-900">Shift Closed — Cash Variance Summary</h2>
          <dl className="mt-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <dt className="text-slate-500">Terminal</dt>
              <dd className="font-mono">{closedSummary.terminal_code}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Expected Cash</dt>
              <dd className="font-mono tabular-nums font-semibold">{formatUSD(closedSummary.expected_cash_cents)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Counted Cash</dt>
              <dd className="font-mono tabular-nums font-semibold">{formatUSD(closedSummary.counted_cash_cents ?? 0)}</dd>
            </div>
            <div className="flex justify-between border-t border-slate-200 pt-2">
              <dt className="font-semibold text-slate-900">Variance</dt>
              <dd className={`font-mono tabular-nums font-bold ${(closedSummary.variance_cents ?? 0) === 0 ? 'text-emerald-700' : 'text-amber-700'}`}>
                {formatUSD(closedSummary.variance_cents ?? 0)}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {loading ? (
        <div className="p-10 text-center text-sm text-slate-500">Loading assigned terminals & catalog...</div>
      ) : !activeSession ? (
        /* Open Shift Screen */
        <div className="mx-auto my-10 w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-xs">
          <h1 className="text-xl font-bold text-slate-900">Open Cash Session</h1>
          <p className="mt-1 text-sm text-slate-600">
            Select your assigned POS terminal and count opening drawer cash (USD) before ringing counter sales.
          </p>

          {terminals.length === 0 ? (
            <p className="mt-4 text-sm text-red-600">
              No POS terminals are assigned to your user account. Contact an Admin or Owner.
            </p>
          ) : (
            <form onSubmit={handleOpenSession} className="mt-5 space-y-4">
              <div>
                <label htmlFor="pos-term-select" className="block text-sm font-medium text-slate-700 mb-1">
                  Assigned Terminal & Branch
                </label>
                <select
                  id="pos-term-select"
                  value={selectedTerminalId}
                  onChange={(e) => setSelectedTerminalId(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                >
                  {terminals.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.code} — {t.branch_name} ({t.location_name})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="pos-opening-cash" className="block text-sm font-medium text-slate-700 mb-1">
                  Opening Cash Float (USD)
                </label>
                <input
                  id="pos-opening-cash"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={openingCashUsd}
                  onChange={(e) => setOpeningCashUsd(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm"
                />
              </div>
              <button
                type="submit"
                className="w-full rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800"
              >
                Open Cash Session
              </button>
            </form>
          )}
        </div>
      ) : (
        /* Active POS Counter Split Layout */
        <div className="no-print flex-1 grid grid-cols-1 lg:grid-cols-12 gap-5 p-5">
          {/* Left: Search + Product Tiles */}
          <div className="lg:col-span-7 flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3">
              <div className="text-xs text-slate-600">
                <strong className="text-slate-900">{activeSession.terminal_code}</strong> · {activeSession.branch_name}
              </div>
              <div className="flex items-center gap-4 text-xs">
                <span className="text-slate-500">
                  Expected Drawer:{' '}
                  <strong className="font-mono tabular-nums text-slate-900">
                    {formatUSD(activeSession.expected_cash_cents)}
                  </strong>
                </span>
                {openSessions.length > 1 && (
                  <select
                    aria-label="Switch open session"
                    value={activeSession.id}
                    onChange={(e) => {
                      const found = openSessions.find((s) => s.id === e.target.value);
                      if (found) setActiveSession(found);
                    }}
                    className="rounded border border-slate-300 px-2 py-1 text-xs"
                  >
                    {openSessions.map((s) => (
                      <option key={s.id} value={s.id}>{s.terminal_code}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Scan barcode, type SKU, or search product..."
                aria-label="Search POS products by barcode, SKU, or name"
                className="w-full rounded-lg border border-slate-300 bg-white pl-10 pr-4 py-2.5 text-sm focus:border-blue-700 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {filteredProducts.map((p) => {
                const branchAvailMilli = p.stockByLocation[activeSession.stock_location_id] ?? 0;
                const out = branchAvailMilli < 1000;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={out}
                    onClick={() => addItemToCart(p)}
                    className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-4 text-left transition-colors hover:border-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <div>
                      <div className="flex items-center justify-between text-[11px] font-mono text-slate-500">
                        <span>{p.sku}</span>
                        <span className={out ? 'text-red-600 font-semibold' : 'text-emerald-700 font-semibold'}>
                          {formatQty(branchAvailMilli)} {p.base_unit}
                        </span>
                      </div>
                      <h3 className="mt-1.5 text-sm font-semibold text-slate-900 leading-snug">{p.name}</h3>
                    </div>
                    <div className="mt-3 flex items-baseline justify-between border-t border-slate-100 pt-2.5">
                      <span className="font-mono text-base font-bold tabular-nums text-slate-900">
                        {formatUSD(p.sale_price_cents)}
                      </span>
                      <span className="text-xs text-slate-500">/ {p.base_unit}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right: POS Cart, Customer Credit & Payment Panel */}
          <div className="lg:col-span-5 flex flex-col rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5 flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Current Sale ({cart.length})</h2>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCart([])}
                  className="text-xs font-medium text-red-600 hover:underline"
                >
                  Clear Cart
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 px-5 py-2 max-h-[340px]">
              {cart.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-400">
                  Select products on the left to build a counter sale.
                </p>
              ) : (
                cart.map((line, idx) => (
                  <div key={`${line.product.id}-${line.unitName}`} className="py-3 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900">{line.product.name}</span>
                      <span className="font-mono text-sm font-bold tabular-nums text-slate-900">
                        {formatUSD(Math.round((line.qtyMilli * line.unitPriceCents) / 1000))}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setCart((prev) =>
                              prev
                                .map((l, i) => (i === idx ? { ...l, qtyMilli: l.qtyMilli - 1000 } : l))
                                .filter((l) => l.qtyMilli > 0),
                            )
                          }
                          aria-label={`Decrease ${line.product.name}`}
                          className="rounded border border-slate-300 p-1 hover:bg-slate-50"
                        >
                          <Minus className="w-3.5 h-3.5" />
                        </button>
                        <input
                          type="number"
                          step="0.5"
                          min="0.5"
                          aria-label={`Quantity for ${line.product.name}`}
                          value={line.qtyMilli / 1000}
                          onChange={(e) => {
                            const val = Math.max(0.5, Number(e.target.value) || 1);
                            setCart((prev) =>
                              prev.map((l, i) => (i === idx ? { ...l, qtyMilli: toQtyMilli(val) } : l)),
                            );
                          }}
                          className="w-16 rounded border border-slate-300 px-2 py-1 text-center font-mono text-xs"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setCart((prev) =>
                              prev.map((l, i) => (i === idx ? { ...l, qtyMilli: l.qtyMilli + 1000 } : l)),
                            )
                          }
                          aria-label={`Increase ${line.product.name}`}
                          className="rounded border border-slate-300 p-1 hover:bg-slate-50"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <select
                          aria-label={`Unit for ${line.product.name}`}
                          value={line.unitName}
                          onChange={(e) => changeLineUnit(idx, e.target.value)}
                          className="rounded border border-slate-300 px-2 py-1 text-xs"
                        >
                          <option value={line.product.base_unit}>{line.product.base_unit}</option>
                          {line.product.alternateUnits.map((au) => (
                            <option key={au.id} value={au.unit_name}>{au.unit_name}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setCart((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label={`Remove ${line.product.name}`}
                          className="text-slate-400 hover:text-red-600"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Customer, Discount & Payment Section */}
            <div className="border-t border-slate-200 p-5 space-y-4 bg-slate-50/70">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="pos-cust" className="block text-xs font-medium text-slate-700 mb-1">
                    Customer (Optional / Required for Credit)
                  </label>
                  <select
                    id="pos-cust"
                    value={selectedCustomerId}
                    onChange={(e) => setSelectedCustomerId(e.target.value)}
                    className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs"
                  >
                    <option value="">Walk-in Customer</option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.credit_limit_cents > 0 ? `(Avail: ${formatUSD(Math.max(0, c.credit_limit_cents - c.outstanding_cents))})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="pos-discount" className="block text-xs font-medium text-slate-700 mb-1">
                    Order Discount (USD)
                  </label>
                  <input
                    id="pos-discount"
                    type="number"
                    min="0"
                    step="0.50"
                    value={discountUsd}
                    onChange={(e) => setDiscountUsd(e.target.value)}
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-xs"
                  />
                </div>
              </div>

              {selectedCustomer && selectedCustomer.credit_limit_cents > 0 && (
                <div className="rounded border border-slate-200 bg-white px-3 py-2 text-xs flex justify-between">
                  <span className="text-slate-600">
                    Limit: <strong className="font-mono">{formatUSD(selectedCustomer.credit_limit_cents)}</strong> · Outstanding:{' '}
                    <strong className="font-mono">{formatUSD(selectedCustomer.outstanding_cents)}</strong>
                  </span>
                  <span className="font-mono font-semibold text-blue-700">
                    Avail: {formatUSD(Math.max(0, selectedCustomer.credit_limit_cents - selectedCustomer.outstanding_cents))}
                  </span>
                </div>
              )}

              {/* Payment Method Tabs */}
              <div>
                <p className="text-xs font-medium text-slate-700 mb-1.5">Payment Method</p>
                <div className="grid grid-cols-4 gap-1 rounded-md bg-slate-200/80 p-1">
                  {(['CASH', 'ZAAD', 'SPLIT', 'CREDIT'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPayMode(m)}
                      className={`rounded py-1.5 text-xs font-semibold transition-colors ${
                        payMode === m ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              {payMode === 'SPLIT' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="pos-split-cash" className="block text-xs font-medium text-slate-700 mb-1">Cash Part (USD)</label>
                    <input
                      id="pos-split-cash"
                      type="number"
                      min="0"
                      step="0.01"
                      value={splitCashUsd}
                      onChange={(e) => setSplitCashUsd(e.target.value)}
                      className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label htmlFor="pos-zaad-ref" className="block text-xs font-medium text-slate-700 mb-1">ZAAD Ref</label>
                    <input
                      id="pos-zaad-ref"
                      value={zaadRef}
                      onChange={(e) => setZaadRef(e.target.value)}
                      placeholder="ZAAD tx ID"
                      className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              {payMode === 'ZAAD' && (
                <div>
                  <label htmlFor="pos-zaad-single" className="block text-xs font-medium text-slate-700 mb-1">ZAAD Reference</label>
                  <input
                    id="pos-zaad-single"
                    value={zaadRef}
                    onChange={(e) => setZaadRef(e.target.value)}
                    placeholder="Optional provider reference"
                    className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              )}

              <div className="space-y-1 border-t border-slate-200 pt-3 text-sm">
                <div className="flex justify-between text-slate-600">
                  <span>Subtotal</span>
                  <span className="font-mono tabular-nums">{formatUSD(subtotalCents)}</span>
                </div>
                {discountCents > 0 && (
                  <div className="flex justify-between text-amber-700">
                    <span>Discount</span>
                    <span className="font-mono tabular-nums">-{formatUSD(discountCents)}</span>
                  </div>
                )}
                <div className="flex justify-between text-lg font-bold text-slate-900">
                  <span>Total Due</span>
                  <span className="font-mono tabular-nums">{formatUSD(totalCents)}</span>
                </div>
              </div>

              <button
                type="button"
                disabled={cart.length === 0 || submittingSale}
                onClick={handleCompleteSale}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500"
              >
                <Banknote className="w-4 h-4" aria-hidden="true" />
                <span>{submittingSale ? 'Posting Sale...' : `Complete POS Sale (${formatUSD(totalCents)})`}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Printable Receipt Modal */}
      {receipt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="receipt-title"
        >
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-xl">
            <div className="no-print flex items-center justify-between border-b border-slate-200 pb-3 mb-4">
              <h2 id="receipt-title" className="text-base font-bold text-slate-900">POS Receipt</h2>
              <button
                type="button"
                onClick={() => setReceipt(null)}
                aria-label="Close receipt"
                className="rounded p-1 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="font-mono text-xs space-y-3 text-slate-800">
              <div className="text-center border-b border-dashed border-slate-300 pb-3">
                <img
                  src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
                  alt="MBM Maasha Allah Building Materials"
                  className="mx-auto mb-2 h-14 w-auto object-contain"
                />
                <p className="text-sm font-bold text-slate-900">MAASHA ALLAH BUILDING MATERIALS (MBM)</p>
                <p className="text-[11px] text-slate-500">Build Better, Build Stronger</p>
                <p>{receipt.branch_name} ({receipt.terminal_code})</p>
                <p>{receipt.branch_address}</p>
                <p className="mt-1 font-semibold">Sale #{receipt.sale_number}</p>
                <p>{formatMogadishuTime(receipt.created_at)} (Africa/Mogadishu)</p>
                <p>Cashier: {receipt.cashier_name}</p>
                {receipt.customer_name && <p>Customer: {receipt.customer_name}</p>}
              </div>

              <div className="border-b border-dashed border-slate-300 pb-3 space-y-1.5">
                {receipt.items.map((item, i) => (
                  <div key={i} className="flex justify-between gap-2">
                    <span>
                      {item.product_name} ({formatQty(item.qty_milli)} {item.unit_name})
                    </span>
                    <span className="tabular-nums shrink-0">{formatUSD(item.line_total_cents)}</span>
                  </div>
                ))}
              </div>

              <div className="space-y-1">
                <div className="flex justify-between">
                  <span>Subtotal</span>
                  <span className="tabular-nums">{formatUSD(receipt.subtotal_cents)}</span>
                </div>
                {receipt.discount_cents > 0 && (
                  <div className="flex justify-between">
                    <span>Discount</span>
                    <span className="tabular-nums">-{formatUSD(receipt.discount_cents)}</span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-sm text-slate-900 pt-1">
                  <span>TOTAL (USD)</span>
                  <span className="tabular-nums">{formatUSD(receipt.total_cents)}</span>
                </div>
                {receipt.payments.map((p, i) => (
                  <div key={i} className="flex justify-between text-slate-600">
                    <span>Paid ({p.method})</span>
                    <span className="tabular-nums">{formatUSD(p.amount_cents)}</span>
                  </div>
                ))}
                {receipt.credit_cents > 0 && (
                  <div className="flex justify-between font-semibold text-amber-800">
                    <span>Receivable Balance</span>
                    <span className="tabular-nums">{formatUSD(receipt.credit_cents)}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="no-print mt-6 flex gap-3">
              <button
                type="button"
                onClick={() => window.print()}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                <Printer className="w-4 h-4" aria-hidden="true" />
                <span>Print Receipt</span>
              </button>
              <button
                type="button"
                onClick={() => setReceipt(null)}
                className="rounded-md border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
              >
                New Sale
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cash In/Out Modal */}
      {cashMovModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleCashMovement} className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Drawer Cash Movement</h2>
              <button type="button" onClick={() => setCashMovModal(null)} aria-label="Close"><X className="w-4 h-4" /></button>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setCashMovModal('in')}
                className={`flex-1 rounded py-1.5 text-xs font-semibold ${cashMovModal === 'in' ? 'bg-slate-900 text-white' : 'bg-slate-100'}`}
              >
                Cash In
              </button>
              <button
                type="button"
                onClick={() => setCashMovModal('out')}
                className={`flex-1 rounded py-1.5 text-xs font-semibold ${cashMovModal === 'out' ? 'bg-slate-900 text-white' : 'bg-slate-100'}`}
              >
                Cash Out
              </button>
            </div>
            <div>
              <label htmlFor="cm-amt" className="block text-xs font-medium text-slate-700 mb-1">Amount (USD)</label>
              <input id="cm-amt" type="number" step="0.01" min="0.01" required value={cashMovUsd} onChange={(e) => setCashMovUsd(e.target.value)} className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm" />
            </div>
            <div>
              <label htmlFor="cm-reason" className="block text-xs font-medium text-slate-700 mb-1">Reason</label>
              <input id="cm-reason" required value={cashMovReason} onChange={(e) => setCashMovReason(e.target.value)} placeholder="Safe drop or change float" className="w-full rounded border border-slate-300 px-3 py-2 text-sm" />
            </div>
            <button type="submit" className="w-full rounded-md bg-blue-700 py-2 text-sm font-semibold text-white">Save Movement</button>
          </form>
        </div>
      )}

      {/* Close Shift Modal */}
      {closeModalOpen && activeSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleCloseShift} className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Close Cash Shift</h2>
              <button type="button" onClick={() => setCloseModalOpen(false)} aria-label="Close"><X className="w-4 h-4" /></button>
            </div>
            <div className="rounded bg-slate-50 p-3 text-xs flex justify-between">
              <span className="text-slate-600">System Expected Cash</span>
              <span className="font-mono font-bold text-slate-900">{formatUSD(activeSession.expected_cash_cents)}</span>
            </div>
            <div>
              <label htmlFor="close-counted" className="block text-xs font-medium text-slate-700 mb-1">Counted Drawer Cash (USD)</label>
              <input id="close-counted" type="number" step="0.01" min="0" required value={countedCashUsd} onChange={(e) => setCountedCashUsd(e.target.value)} className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-sm" />
            </div>
            <div>
              <label htmlFor="close-notes" className="block text-xs font-medium text-slate-700 mb-1">Variance / Closing Notes</label>
              <input id="close-notes" value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} className="w-full rounded border border-slate-300 px-3 py-2 text-sm" />
            </div>
            <button type="submit" className="w-full rounded-md bg-amber-600 py-2 text-sm font-semibold text-white hover:bg-amber-700">
              Confirm & Close Shift
            </button>
          </form>
        </div>
      )}

      {/* Return Modal */}
      {returnModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleSubmitReturn} className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-slate-900">Process POS Return</h2>
              <button type="button" onClick={() => setReturnModalOpen(false)} aria-label="Close"><X className="w-4 h-4" /></button>
            </div>
            {returnStatusMsg && (
              <div className="rounded bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800">{returnStatusMsg}</div>
            )}
            <div>
              <label htmlFor="ret-sale" className="block text-xs font-medium text-slate-700 mb-1">Original POS Sale</label>
              <select
                id="ret-sale"
                value={returnSaleId}
                onChange={(e) => {
                  setReturnSaleId(e.target.value);
                  const found = recentSales.find((s) => s.id === e.target.value);
                  if (found && found.items.length > 0) setReturnProdId(found.items[0].product_id);
                }}
                className="w-full rounded border border-slate-300 px-3 py-2 text-xs"
              >
                {recentSales.map((s) => (
                  <option key={s.id} value={s.id}>{s.sale_number} — {formatUSD(s.total_cents)}</option>
                ))}
              </select>
            </div>
            {activeSaleForReturn && (
              <div>
                <label htmlFor="ret-item" className="block text-xs font-medium text-slate-700 mb-1">Item to Return</label>
                <select id="ret-item" value={returnProdId} onChange={(e) => setReturnProdId(e.target.value)} className="w-full rounded border border-slate-300 px-3 py-2 text-xs">
                  {activeSaleForReturn.items.map((it) => (
                    <option key={it.product_id} value={it.product_id}>
                      {it.product_name} (Sold: {formatQty(it.qty_milli)} {it.unit_name})
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="ret-qty" className="block text-xs font-medium text-slate-700 mb-1">Return Qty</label>
                <input id="ret-qty" type="number" step="0.5" min="0.5" required value={returnQty} onChange={(e) => setReturnQty(e.target.value)} className="w-full rounded border border-slate-300 px-2.5 py-2 font-mono text-xs" />
              </div>
              <div>
                <label htmlFor="ret-disp" className="block text-xs font-medium text-slate-700 mb-1">Inspection</label>
                <select id="ret-disp" value={returnDisposition} onChange={(e) => setReturnDisposition(e.target.value as 'restock' | 'damaged')} className="w-full rounded border border-slate-300 px-2 py-2 text-xs">
                  <option value="restock">Restock</option>
                  <option value="damaged">Damaged</option>
                </select>
              </div>
              <div>
                <label htmlFor="ret-method" className="block text-xs font-medium text-slate-700 mb-1">Refund</label>
                <select id="ret-method" value={returnRefundMethod} onChange={(e) => setReturnRefundMethod(e.target.value as 'CASH' | 'ZAAD' | 'CREDIT_NOTE')} className="w-full rounded border border-slate-300 px-2 py-2 text-xs">
                  <option value="CASH">Cash</option>
                  <option value="ZAAD">ZAAD</option>
                  <option value="CREDIT_NOTE">Credit Note</option>
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="ret-reason" className="block text-xs font-medium text-slate-700 mb-1">Mandatory Reason</label>
              <input id="ret-reason" required value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="Customer excess or damaged unit" className="w-full rounded border border-slate-300 px-3 py-2 text-sm" />
            </div>
            <button type="submit" className="w-full rounded-md bg-blue-700 py-2 text-sm font-semibold text-white">Submit Return</button>
          </form>
        </div>
      )}
    </div>
  );
}
