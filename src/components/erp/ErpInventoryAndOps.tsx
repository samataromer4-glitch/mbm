import { useEffect, useState, type FormEvent } from 'react';
import type { AuthUserDTO } from '../../domain/types.ts';
import { formatMogadishuTime, formatQty, formatUSD, toCents, toQtyMilli } from '../../domain/rules.ts';
import { apiRequest } from '../../lib/api.ts';

interface ErpOpsProps {
  section: 'products' | 'inventory' | 'purchasing' | 'transfers' | 'online_orders' | 'sales';
  authUser: AuthUserDTO;
}

export function ErpInventoryAndOps({ section, authUser }: ErpOpsProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Products state
  const [products, setProducts] = useState<Array<Record<string, unknown>>>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [newProd, setNewProd] = useState({
    categoryId: 'cat-cement', sku: '', name: '', description: '', baseUnit: 'piece', saleUsd: '', costUsd: '',
  });

  // Inventory state
  const [locations, setLocations] = useState<Array<{ id: string; name: string; code: string; location_type: string }>>([]);
  const [balances, setBalances] = useState<Array<Record<string, unknown>>>([]);
  const [movements, setMovements] = useState<Array<Record<string, unknown>>>([]);
  const [invView, setInvView] = useState<'balances' | 'movements' | 'adjust'>('balances');
  const [adjForm, setAdjForm] = useState({ productId: '', locationId: 'loc-central', countedQty: '', reason: '' });

  // Purchasing state
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string; phone: string }>>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<Array<Record<string, unknown>>>([]);
  const [receipts, setReceipts] = useState<Array<Record<string, unknown>>>([]);
  const [poForm, setPoForm] = useState({ supplierId: 'sup-horyaal', productId: 'prod-cem-425', qty: '50', costUsd: '6.80' });
  const [receiveLocation, setReceiveLocation] = useState('loc-central');

  // Transfers state
  const [transfers, setTransfers] = useState<Array<Record<string, unknown>>>([]);
  const [trfForm, setTrfForm] = useState({ sourceId: 'loc-central', destId: 'loc-br1', productId: 'prod-cem-425', qty: '20', notes: '' });

  // Online Orders state
  const [onlineOrders, setOnlineOrders] = useState<Array<Record<string, unknown>>>([]);

  // Sales & Sessions state
  const [sales, setSales] = useState<Array<Record<string, unknown>>>([]);
  const [sessions, setSessions] = useState<Array<Record<string, unknown>>>([]);
  const [returnsList, setReturnsList] = useState<Array<Record<string, unknown>>>([]);

  async function loadSection() {
    setLoading(true);
    setError(null);
    try {
      if (section === 'products') {
        const res = await apiRequest<{ products: Array<Record<string, unknown>>; categories: Array<{ id: string; name: string }> }>('/api/erp/products');
        setProducts(res.products);
        setCategories(res.categories);
      } else if (section === 'inventory') {
        const [invRes, prodRes] = await Promise.all([
          apiRequest<{ locations: typeof locations; balances: Array<Record<string, unknown>>; movements: Array<Record<string, unknown>> }>('/api/erp/inventory'),
          apiRequest<{ products: Array<Record<string, unknown>> }>('/api/erp/products'),
        ]);
        setLocations(invRes.locations);
        setBalances(invRes.balances);
        setMovements(invRes.movements);
        setProducts(prodRes.products);
        if (prodRes.products.length > 0 && !adjForm.productId) {
          setAdjForm((f) => ({ ...f, productId: String(prodRes.products[0].id) }));
        }
      } else if (section === 'purchasing') {
        const [purRes, prodRes, invRes] = await Promise.all([
          apiRequest<{ suppliers: typeof suppliers; purchaseOrders: Array<Record<string, unknown>>; receipts: Array<Record<string, unknown>> }>('/api/erp/purchasing'),
          apiRequest<{ products: Array<Record<string, unknown>> }>('/api/erp/products'),
          apiRequest<{ locations: typeof locations }>('/api/erp/inventory'),
        ]);
        setSuppliers(purRes.suppliers);
        setPurchaseOrders(purRes.purchaseOrders);
        setReceipts(purRes.receipts);
        setProducts(prodRes.products);
        setLocations(invRes.locations);
      } else if (section === 'transfers') {
        const [trfRes, invRes, prodRes] = await Promise.all([
          apiRequest<{ transfers: Array<Record<string, unknown>> }>('/api/erp/transfers'),
          apiRequest<{ locations: typeof locations }>('/api/erp/inventory'),
          apiRequest<{ products: Array<Record<string, unknown>> }>('/api/erp/products'),
        ]);
        setTransfers(trfRes.transfers);
        setLocations(invRes.locations);
        setProducts(prodRes.products);
      } else if (section === 'online_orders') {
        const res = await apiRequest<{ orders: Array<Record<string, unknown>> }>('/api/erp/orders');
        setOnlineOrders(res.orders);
      } else if (section === 'sales') {
        const res = await apiRequest<{ sales: Array<Record<string, unknown>>; sessions: Array<Record<string, unknown>>; returns: Array<Record<string, unknown>> }>('/api/erp/sales');
        setSales(res.sales);
        setSessions(res.sessions);
        setReturnsList(res.returns);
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

  async function handleCreateProduct(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/erp/products', {
        method: 'POST',
        body: JSON.stringify({
          categoryId: newProd.categoryId,
          sku: newProd.sku,
          name: newProd.name,
          description: newProd.description,
          baseUnit: newProd.baseUnit,
          salePriceCents: toCents(newProd.saleUsd),
          costCents: toCents(newProd.costUsd),
        }),
      });
      setNewProd({ categoryId: 'cat-cement', sku: '', name: '', description: '', baseUnit: 'piece', saleUsd: '', costUsd: '' });
      setNotice('Product created across all locations.');
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function togglePublish(id: string, current: number) {
    setError(null);
    try {
      await apiRequest(`/api/erp/products/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isPublished: current !== 1 }),
      });
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handlePostAdjustment(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/erp/stock-adjustments', {
        method: 'POST',
        body: JSON.stringify({
          productId: adjForm.productId,
          locationId: adjForm.locationId,
          countedQtyMilli: toQtyMilli(adjForm.countedQty),
          reason: adjForm.reason,
        }),
      });
      setNotice('Stock adjustment posted to immutable ledger & accounting.');
      setAdjForm((f) => ({ ...f, countedQty: '', reason: '' }));
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCreatePo(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/erp/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({
          supplierId: poForm.supplierId,
          expectedDate: new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10),
          approveImmediately: true,
          items: [{ productId: poForm.productId, orderedQtyMilli: toQtyMilli(poForm.qty), unitCostCents: toCents(poForm.costUsd) }],
        }),
      });
      setNotice('Purchase Order created & approved.');
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleReceiveFullPo(po: Record<string, unknown>) {
    setError(null);
    const items = (po.items as Array<Record<string, unknown>>)
      .map((i) => ({
        poItemId: String(i.id),
        receivedQtyMilli: Number(i.ordered_qty_milli) - Number(i.received_qty_milli),
      }))
      .filter((i) => i.receivedQtyMilli > 0);
    if (items.length === 0) return;

    try {
      const res = await apiRequest<{ receiptNumber: string }>('/api/erp/goods-receipts', {
        method: 'POST',
        body: JSON.stringify({ poId: String(po.id), locationId: receiveLocation, items }),
      });
      setNotice(`Goods Receipt ${res.receiptNumber} posted — stock & Accounts Payable updated.`);
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCreateTransfer(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiRequest<{ transferNumber: string }>('/api/erp/transfers', {
        method: 'POST',
        body: JSON.stringify({
          sourceLocationId: trfForm.sourceId,
          destinationLocationId: trfForm.destId,
          notes: trfForm.notes,
          items: [{ productId: trfForm.productId, qtyMilli: toQtyMilli(trfForm.qty) }],
        }),
      });
      setNotice(`Transfer ${res.transferNumber} created in draft.`);
      setTrfForm((f) => ({ ...f, notes: '' }));
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleTransferAction(id: string, action: 'dispatch' | 'receive' | 'cancel') {
    setError(null);
    try {
      await apiRequest(`/api/erp/transfers/${id}/${action}`, { method: 'POST' });
      setNotice(`Transfer ${action} completed.`);
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleOnlineOrderStatus(orderId: string, status: string) {
    setError(null);
    try {
      await apiRequest(`/api/erp/orders/${orderId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status, reason: `Updated in ERP by ${authUser.fullName}` }),
      });
      setNotice(`Order updated to ${status.toUpperCase()}.`);
      loadSection();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (loading) return <div className="p-8 text-sm text-slate-500">Loading module data...</div>;

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {notice}
        </div>
      )}

      {/* PRODUCTS */}
      {section === 'products' && (
        <div className="space-y-6">
          {authUser.permissions.includes('products.create') && (
            <form onSubmit={handleCreateProduct} className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
              <h2 className="text-base font-bold text-slate-900">Add New Product</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <input required placeholder="SKU (e.g. STL-WIR-10)" value={newProd.sku} onChange={(e) => setNewProd({ ...newProd, sku: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input required placeholder="Product Name" value={newProd.name} onChange={(e) => setNewProd({ ...newProd, name: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
                <select value={newProd.categoryId} onChange={(e) => setNewProd({ ...newProd, categoryId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input required placeholder="Base Unit (bag, piece...)" value={newProd.baseUnit} onChange={(e) => setNewProd({ ...newProd, baseUnit: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs" />
                <input required type="number" step="0.01" placeholder="Sale Price (USD)" value={newProd.saleUsd} onChange={(e) => setNewProd({ ...newProd, saleUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input required type="number" step="0.01" placeholder="Unit Cost (USD)" value={newProd.costUsd} onChange={(e) => setNewProd({ ...newProd, costUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                <input required placeholder="Short Description" value={newProd.description} onChange={(e) => setNewProd({ ...newProd, description: e.target.value })} className="sm:col-span-2 rounded border border-slate-300 px-3 py-2 text-xs" />
              </div>
              <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800">
                Create Product
              </button>
            </form>
          )}

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">SKU</th>
                  <th className="px-4 py-3 font-semibold">Product</th>
                  <th className="px-4 py-3 font-semibold">Category</th>
                  <th className="px-4 py-3 font-semibold">Unit</th>
                  <th className="px-4 py-3 font-semibold text-right">Sale (USD)</th>
                  <th className="px-4 py-3 font-semibold text-right">Cost (USD)</th>
                  <th className="px-4 py-3 font-semibold">Online Visibility</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products.map((p) => (
                  <tr key={String(p.id)} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-mono text-slate-700">{String(p.sku)}</td>
                    <td className="px-4 py-3 font-medium text-slate-900">{String(p.name)}</td>
                    <td className="px-4 py-3 text-slate-600">{String(p.category_name)}</td>
                    <td className="px-4 py-3 text-slate-600">{String(p.base_unit)}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold">{formatUSD(Number(p.sale_price_cents))}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600">
                      {p.cost_cents !== undefined ? formatUSD(Number(p.cost_cents)) : 'Restricted'}
                    </td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => togglePublish(String(p.id), Number(p.is_published))}
                        className={`text-xs font-semibold ${Number(p.is_published) === 1 ? 'text-emerald-700' : 'text-slate-500'} hover:underline`}
                      >
                        {Number(p.is_published) === 1 ? 'Published (Public)' : 'Hidden'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* INVENTORY */}
      {section === 'inventory' && (
        <div className="space-y-5">
          <div className="flex gap-1.5 rounded-md bg-slate-200/70 p-1 w-fit">
            {([
              ['balances', 'Balances by Location'],
              ['movements', 'Immutable Movement Ledger'],
              ['adjust', 'Stock Count & Adjustment'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setInvView(key)}
                className={`rounded px-3.5 py-1.5 text-xs font-semibold ${invView === key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'}`}
              >
                {label}
              </button>
            ))}
          </div>

          {invView === 'balances' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Product</th>
                    <th className="px-4 py-3 font-semibold">Location</th>
                    <th className="px-4 py-3 font-semibold text-right">On Hand</th>
                    <th className="px-4 py-3 font-semibold text-right">Reserved</th>
                    <th className="px-4 py-3 font-semibold text-right">Available</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {balances.map((b) => (
                    <tr key={String(b.id)} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5">
                        <span className="font-mono text-slate-500 mr-2">{String(b.sku)}</span>
                        <span className="font-medium text-slate-900">{String(b.product_name)}</span>
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{String(b.location_name)}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatQty(Number(b.quantity_on_hand_milli))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">{formatQty(Number(b.quantity_reserved_milli))}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold text-slate-900">
                        {formatQty(Number(b.available_milli))} {String(b.base_unit)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {invView === 'movements' && (
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Time (Mogadishu)</th>
                    <th className="px-4 py-3 font-semibold">Type</th>
                    <th className="px-4 py-3 font-semibold">Product</th>
                    <th className="px-4 py-3 font-semibold">Location</th>
                    <th className="px-4 py-3 font-semibold text-right">On-Hand Δ</th>
                    <th className="px-4 py-3 font-semibold text-right">Reserved Δ</th>
                    <th className="px-4 py-3 font-semibold">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {movements.map((m) => (
                    <tr key={String(m.id)}>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{formatMogadishuTime(String(m.created_at))}</td>
                      <td className="px-4 py-2.5 font-mono font-semibold text-slate-800">{String(m.movement_type)}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-900">{String(m.product_name)}</td>
                      <td className="px-4 py-2.5 text-slate-600">{String(m.location_name)}</td>
                      <td className={`px-4 py-2.5 text-right font-mono tabular-nums ${Number(m.qty_delta_milli) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                        {Number(m.qty_delta_milli) > 0 ? '+' : ''}{formatQty(Number(m.qty_delta_milli))}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                        {Number(m.reserved_delta_milli) !== 0 ? `${Number(m.reserved_delta_milli) > 0 ? '+' : ''}${formatQty(Number(m.reserved_delta_milli))}` : '0'}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{String(m.reason)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {invView === 'adjust' && (
            <form onSubmit={handlePostAdjustment} className="max-w-xl rounded-lg border border-slate-200 bg-white p-6 space-y-4">
              <h2 className="text-base font-bold text-slate-900">Physical Stock Count & Audited Adjustment</h2>
              <div>
                <label htmlFor="adj-prod" className="block text-xs font-medium text-slate-700 mb-1">Product</label>
                <select id="adj-prod" value={adjForm.productId} onChange={(e) => setAdjForm({ ...adjForm, productId: e.target.value })} className="w-full rounded border border-slate-300 px-3 py-2 text-xs">
                  {products.map((p) => <option key={String(p.id)} value={String(p.id)}>{String(p.sku)} — {String(p.name)}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="adj-loc" className="block text-xs font-medium text-slate-700 mb-1">Stock Location</label>
                  <select id="adj-loc" value={adjForm.locationId} onChange={(e) => setAdjForm({ ...adjForm, locationId: e.target.value })} className="w-full rounded border border-slate-300 px-3 py-2 text-xs">
                    {locations.filter((l) => l.location_type !== 'transit').map((l) => (
                      <option key={l.id} value={l.id}>{l.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="adj-qty" className="block text-xs font-medium text-slate-700 mb-1">Physical Counted Qty</label>
                  <input id="adj-qty" type="number" step="0.5" min="0" required value={adjForm.countedQty} onChange={(e) => setAdjForm({ ...adjForm, countedQty: e.target.value })} className="w-full rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
                </div>
              </div>
              <div>
                <label htmlFor="adj-reason" className="block text-xs font-medium text-slate-700 mb-1">Mandatory Audit Reason</label>
                <input id="adj-reason" required value={adjForm.reason} onChange={(e) => setAdjForm({ ...adjForm, reason: e.target.value })} placeholder="Cycle count reconciliation" className="w-full rounded border border-slate-300 px-3 py-2 text-xs" />
              </div>
              <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800">
                Post Audited Adjustment
              </button>
            </form>
          )}
        </div>
      )}

      {/* PURCHASING */}
      {section === 'purchasing' && (
        <div className="space-y-6">
          <form onSubmit={handleCreatePo} className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <h2 className="text-base font-bold text-slate-900">New Approved Purchase Order</h2>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <select value={poForm.supplierId} onChange={(e) => setPoForm({ ...poForm, supplierId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <select value={poForm.productId} onChange={(e) => setPoForm({ ...poForm, productId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {products.map((p) => <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>)}
              </select>
              <input type="number" min="1" required placeholder="Qty" value={poForm.qty} onChange={(e) => setPoForm({ ...poForm, qty: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              <input type="number" step="0.01" min="0" required placeholder="Unit Cost USD" value={poForm.costUsd} onChange={(e) => setPoForm({ ...poForm, costUsd: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
            </div>
            <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white">Create & Approve PO</button>
          </form>

          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-base font-bold text-slate-900">Purchase Orders & Goods Receiving</h2>
              <div className="flex items-center gap-2 text-xs">
                <span>Receive Into:</span>
                <select value={receiveLocation} onChange={(e) => setReceiveLocation(e.target.value)} className="rounded border border-slate-300 px-2.5 py-1.5 text-xs">
                  {locations.filter((l) => l.location_type === 'central_warehouse' || l.location_type === 'branch_stock').map((l) => (
                    <option key={l.id} value={l.id}>{l.name}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold">PO #</th>
                    <th className="px-3 py-2.5 font-semibold">Supplier</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Items</th>
                    <th className="px-3 py-2.5 font-semibold text-right">Total (USD)</th>
                    <th className="px-3 py-2.5 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {purchaseOrders.map((po) => (
                    <tr key={String(po.id)}>
                      <td className="px-3 py-2.5 font-mono font-semibold">{String(po.po_number)}</td>
                      <td className="px-3 py-2.5">{String(po.supplier_name)}</td>
                      <td className="px-3 py-2.5 uppercase font-semibold text-blue-700">{String(po.status)}</td>
                      <td className="px-3 py-2.5">
                        {(po.items as Array<Record<string, unknown>>).map((it) => (
                          <div key={String(it.id)}>
                            {String(it.product_name)}: {formatQty(Number(it.received_qty_milli))}/{formatQty(Number(it.ordered_qty_milli))} {String(it.base_unit)}
                          </div>
                        ))}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold">{formatUSD(Number(po.total_cents))}</td>
                      <td className="px-3 py-2.5 text-right">
                        {(po.status === 'approved' || po.status === 'partially_received') && (
                          <button type="button" onClick={() => handleReceiveFullPo(po)} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800">
                            Post Goods Receipt
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {receipts.length > 0 && (
            <div className="rounded-lg border border-slate-200 bg-white p-5">
              <h3 className="text-sm font-bold text-slate-900 mb-3">Posted Goods Receipts (GRN)</h3>
              <ul className="divide-y divide-slate-100 text-xs">
                {receipts.map((gr) => (
                  <li key={String(gr.id)} className="py-2 flex justify-between">
                    <span>
                      <strong className="font-mono">{String(gr.receipt_number)}</strong> ({String(gr.po_number)}) → {String(gr.location_name)}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">{formatUSD(Number(gr.total_cents))}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* TRANSFERS */}
      {section === 'transfers' && (
        <div className="space-y-6">
          <form onSubmit={handleCreateTransfer} className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <h2 className="text-base font-bold text-slate-900">Create Inter-Location Stock Transfer</h2>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <select value={trfForm.sourceId} onChange={(e) => setTrfForm({ ...trfForm, sourceId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {locations.filter((l) => l.location_type !== 'transit').map((l) => <option key={l.id} value={l.id}>From: {l.name}</option>)}
              </select>
              <select value={trfForm.destId} onChange={(e) => setTrfForm({ ...trfForm, destId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {locations.filter((l) => l.location_type !== 'transit').map((l) => <option key={l.id} value={l.id}>To: {l.name}</option>)}
              </select>
              <select value={trfForm.productId} onChange={(e) => setTrfForm({ ...trfForm, productId: e.target.value })} className="rounded border border-slate-300 px-3 py-2 text-xs">
                {products.map((p) => <option key={String(p.id)} value={String(p.id)}>{String(p.name)}</option>)}
              </select>
              <input type="number" min="1" required placeholder="Qty" value={trfForm.qty} onChange={(e) => setTrfForm({ ...trfForm, qty: e.target.value })} className="rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
            </div>
            <button type="submit" className="rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white">Create Transfer Draft</button>
          </form>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Transfer #</th>
                  <th className="px-4 py-3 font-semibold">Route</th>
                  <th className="px-4 py-3 font-semibold">Items</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {transfers.map((t) => (
                  <tr key={String(t.id)}>
                    <td className="px-4 py-3 font-mono font-semibold">{String(t.transfer_number)}</td>
                    <td className="px-4 py-3">{String(t.source_name)} → {String(t.destination_name)}</td>
                    <td className="px-4 py-3">
                      {(t.items as Array<Record<string, unknown>>).map((it) => (
                        <div key={String(it.id)}>{String(it.product_name)}: {formatQty(Number(it.qty_milli))} {String(it.base_unit)}</div>
                      ))}
                    </td>
                    <td className="px-4 py-3 uppercase font-semibold text-blue-700">{String(t.status)}</td>
                    <td className="px-4 py-3 text-right space-x-2">
                      {t.status === 'draft' && (
                        <>
                          <button type="button" onClick={() => handleTransferAction(String(t.id), 'dispatch')} className="rounded bg-blue-700 px-2.5 py-1 text-white font-semibold">Dispatch</button>
                          <button type="button" onClick={() => handleTransferAction(String(t.id), 'cancel')} className="rounded border border-slate-300 px-2.5 py-1 text-slate-700">Cancel</button>
                        </>
                      )}
                      {t.status === 'dispatched' && (
                        <>
                          <button type="button" onClick={() => handleTransferAction(String(t.id), 'receive')} className="rounded bg-emerald-700 px-2.5 py-1 text-white font-semibold">Receive</button>
                          <button type="button" onClick={() => handleTransferAction(String(t.id), 'cancel')} className="rounded border border-slate-300 px-2.5 py-1 text-slate-700">Return to Source</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ONLINE ORDERS QUEUE */}
      {section === 'online_orders' && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th className="px-4 py-3 font-semibold">Order #</th>
                <th className="px-4 py-3 font-semibold">Customer & Address</th>
                <th className="px-4 py-3 font-semibold">Internal Hub (Private)</th>
                <th className="px-4 py-3 font-semibold">Payment</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold text-right">Total</th>
                <th className="px-4 py-3 font-semibold text-right">Fulfillment Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {onlineOrders.map((o) => (
                <tr key={String(o.id)}>
                  <td className="px-4 py-3 font-mono font-semibold text-slate-900">{String(o.order_number)}</td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{String(o.customer_name)}</div>
                    <div className="text-slate-500">{String(o.customer_phone)} · {String(o.delivery_address)}</div>
                  </td>
                  <td className="px-4 py-3 text-slate-700">
                    {o.fulfillment_location_name ? String(o.fulfillment_location_name) : 'Unassigned'}
                  </td>
                  <td className="px-4 py-3 font-mono text-slate-600">
                    {String(o.payment_ref)} ({String(o.payment_status || 'pending')})
                  </td>
                  <td className="px-4 py-3 uppercase font-semibold text-blue-700">{String(o.status)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums font-bold">{formatUSD(Number(o.total_cents))}</td>
                  <td className="px-4 py-3 text-right space-x-1.5 whitespace-nowrap">
                    {o.status === 'paid' && (
                      <button type="button" onClick={() => handleOnlineOrderStatus(String(o.id), 'processing')} className="rounded bg-slate-900 px-2.5 py-1 text-white font-semibold">Process</button>
                    )}
                    {(o.status === 'paid' || o.status === 'processing' || o.status === 'ready') && (
                      <button type="button" onClick={() => handleOnlineOrderStatus(String(o.id), 'fulfilled')} className="rounded bg-emerald-700 px-2.5 py-1 text-white font-semibold">Fulfill & Post</button>
                    )}
                    {(o.status === 'pending_payment' || o.status === 'paid' || o.status === 'processing' || o.status === 'ready') && (
                      <button type="button" onClick={() => handleOnlineOrderStatus(String(o.id), 'cancelled')} className="rounded border border-red-300 px-2.5 py-1 text-red-700 font-semibold">Cancel</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* SALES & CASH SESSIONS */}
      {section === 'sales' && (
        <div className="space-y-6">
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3 font-bold text-sm text-slate-900">Posted Sales (POS & Online Fulfilled)</div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Sale #</th>
                  <th className="px-4 py-3 font-semibold">Channel / Branch</th>
                  <th className="px-4 py-3 font-semibold">Customer</th>
                  <th className="px-4 py-3 font-semibold text-right">Total</th>
                  <th className="px-4 py-3 font-semibold text-right">Paid</th>
                  <th className="px-4 py-3 font-semibold text-right">Receivable</th>
                  <th className="px-4 py-3 font-semibold">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sales.map((s) => (
                  <tr key={String(s.id)}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{String(s.sale_number)}</td>
                    <td className="px-4 py-2.5">{String(s.channel)} · {s.branch_name ? String(s.branch_name) : 'Online (branch_id NULL)'}</td>
                    <td className="px-4 py-2.5">{s.customer_name ? String(s.customer_name) : 'Walk-in'}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold">{formatUSD(Number(s.total_cents))}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-700">{formatUSD(Number(s.paid_cents))}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">{formatUSD(Number(s.credit_cents))}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{formatMogadishuTime(String(s.created_at))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-4 py-3 font-bold text-sm text-slate-900">POS Cash Sessions</div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">Terminal</th>
                  <th className="px-4 py-3 font-semibold">Cashier</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold text-right">Opening</th>
                  <th className="px-4 py-3 font-semibold text-right">Expected</th>
                  <th className="px-4 py-3 font-semibold text-right">Counted</th>
                  <th className="px-4 py-3 font-semibold text-right">Variance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sessions.map((ss) => (
                  <tr key={String(ss.id)}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{String(ss.terminal_code)}</td>
                    <td className="px-4 py-2.5">{String(ss.cashier_name)}</td>
                    <td className="px-4 py-2.5 uppercase font-semibold">{String(ss.status)}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatUSD(Number(ss.opening_cash_cents))}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatUSD(Number(ss.expected_cash_cents))}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{ss.counted_cash_cents != null ? formatUSD(Number(ss.counted_cash_cents)) : '—'}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-bold">{ss.variance_cents != null ? formatUSD(Number(ss.variance_cents)) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {returnsList.length > 0 && (
            <div className="rounded-lg border border-slate-200 bg-white p-5">
              <h3 className="text-sm font-bold text-slate-900 mb-3">Returns & Credit Notes</h3>
              <ul className="divide-y divide-slate-100 text-xs">
                {returnsList.map((r) => (
                  <li key={String(r.id)} className="py-2 flex justify-between">
                    <span>
                      <strong className="font-mono">{String(r.return_number)}</strong> (Sale {String(r.sale_number)}) · {String(r.disposition)} · {String(r.reason)}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">{formatUSD(Number(r.total_refund_cents))}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
