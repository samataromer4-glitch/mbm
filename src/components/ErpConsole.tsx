import { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Boxes,
  ClipboardList,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Package,
  Receipt,
  Settings,
  ShoppingBag,
  Store,
  Truck,
  Users,
} from 'lucide-react';
import type { AuthUserDTO } from '../domain/types.ts';
import { formatQty, formatUSD } from '../domain/rules.ts';
import { apiRequest } from '../lib/api.ts';
import { ErpInventoryAndOps } from './erp/ErpInventoryAndOps.tsx';
import { ErpFinanceAndAdmin } from './erp/ErpFinanceAndAdmin.tsx';

type ErpSection =
  | 'dashboard'
  | 'products'
  | 'inventory'
  | 'purchasing'
  | 'transfers'
  | 'online_orders'
  | 'sales'
  | 'customers'
  | 'payments'
  | 'expenses'
  | 'accounting'
  | 'reports'
  | 'admin';

interface ErpConsoleProps {
  authUser: AuthUserDTO;
  onSwitchWorkspace: (mode: 'store' | 'pos') => void;
  onLogout: () => void;
}

export function ErpConsole({ authUser, onSwitchWorkspace, onLogout }: ErpConsoleProps) {
  const [section, setSection] = useState<ErpSection>('dashboard');
  const [branchFilter, setBranchFilter] = useState('all');
  const [dashboard, setDashboard] = useState<{
    kpis: Record<string, number>;
    lowStockRows: Array<Record<string, unknown>>;
    onlineQueueCounts: Array<{ status: string; count: number }>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const navItems: Array<{
    key: ErpSection;
    label: string;
    perm?: string;
    icon: typeof LayoutDashboard;
  }> = [
    { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { key: 'products', label: 'Products & Catalog', perm: 'products.view', icon: Package },
    { key: 'inventory', label: 'Inventory & Ledger', perm: 'inventory.view', icon: Boxes },
    { key: 'purchasing', label: 'Purchasing & GRN', perm: 'purchasing.view', icon: ClipboardList },
    { key: 'transfers', label: 'Stock Transfers', perm: 'inventory.transfer', icon: ArrowLeftRight },
    { key: 'online_orders', label: 'Online Orders', perm: 'orders.online.view', icon: Truck },
    { key: 'sales', label: 'Sales & Cash Shifts', perm: 'sales.view', icon: ShoppingBag },
    { key: 'customers', label: 'Customers & Credit', perm: 'customers.view', icon: Users },
    { key: 'payments', label: 'Payments & ZAAD', perm: 'finance.payments.view', icon: CreditCard },
    { key: 'expenses', label: 'Expenses', perm: 'finance.expenses.create', icon: Receipt },
    { key: 'accounting', label: 'General Ledger', perm: 'accounting.reports.view', icon: BookOpen },
    { key: 'reports', label: 'Reports & P&L', perm: 'accounting.reports.view', icon: BarChart3 },
    { key: 'admin', label: 'Users, Settings & Audit', perm: 'users.manage', icon: Settings },
  ];

  const allowedNav = navItems.filter((n) => !n.perm || authUser.permissions.includes(n.perm));

  async function loadDashboard() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{
        kpis: Record<string, number>;
        lowStockRows: Array<Record<string, unknown>>;
        onlineQueueCounts: Array<{ status: string; count: number }>;
      }>(`/api/erp/dashboard?branchId=${encodeURIComponent(branchFilter)}`);
      setDashboard(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (section === 'dashboard') {
      loadDashboard();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, branchFilter]);

  const currentLabel = navItems.find((n) => n.key === section)?.label ?? 'Dashboard';

  return (
    <div className="min-h-screen flex bg-[#F8FAFC] text-[#0F172A]">
      {/* 256px Fixed Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 flex-col border-r border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-5 py-4 flex items-center gap-3">
          <img
            src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
            alt="MBM Maasha Allah Building Materials"
            className="h-10 w-auto rounded object-contain bg-white shrink-0"
          />
          <div className="min-w-0">
            <span className="block text-base font-bold tracking-tight text-[#0A2E6E] truncate">MBM ERP</span>
            <p className="mt-0.5 text-xs text-slate-500 truncate">{authUser.fullName}</p>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto p-3 space-y-0.5" aria-label="ERP navigation">
          {allowedNav.map((item) => {
            const Icon = item.icon;
            const active = section === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setSection(item.key)}
                className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-blue-800 font-semibold'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-3 space-y-1.5">
          {authUser.permissions.includes('sales.pos.create') && (
            <button
              type="button"
              onClick={() => onSwitchWorkspace('pos')}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <span>Open POS Terminal</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onSwitchWorkspace('store')}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Store className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Public Storefront</span>
          </button>
        </div>
      </aside>

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Breadcrumb Bar */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-white px-6 py-3.5">
          <div className="flex items-center gap-2 text-sm">
            <span className="text-slate-500">Maasha Allah (MBM) ERP</span>
            <span className="text-slate-300">/</span>
            <h1 className="font-semibold text-slate-900">{currentLabel}</h1>
          </div>

          <div className="flex items-center gap-3">
            <select
              aria-label="Mobile ERP section selector"
              value={section}
              onChange={(e) => setSection(e.target.value as ErpSection)}
              className="lg:hidden rounded-md border border-slate-300 px-2.5 py-1.5 text-xs"
            >
              {allowedNav.map((n) => (
                <option key={n.key} value={n.key}>{n.label}</option>
              ))}
            </select>

            <span className="hidden sm:inline text-xs text-slate-500">
              {authUser.roleName} · USD
            </span>

            {authUser.permissions.includes('sales.pos.create') && (
              <button
                type="button"
                onClick={() => onSwitchWorkspace('pos')}
                className="lg:hidden rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
              >
                POS
              </button>
            )}

            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Sign Out</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-7xl w-full mx-auto">
          {section === 'dashboard' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-slate-500">
                  Metrics computed strictly from posted/confirmed records (pending online drafts excluded).
                </p>
                {(authUser.role === 'owner' || authUser.role === 'admin' || authUser.role === 'accountant') && (
                  <select
                    aria-label="Filter dashboard by branch"
                    value={branchFilter}
                    onChange={(e) => setBranchFilter(e.target.value)}
                    className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium"
                  >
                    <option value="all">All Branches & Online</option>
                    <option value="branch-km4">Laanta 1 — KM4</option>
                    <option value="branch-bak">Laanta 2 — Bakaaraha</option>
                  </select>
                )}
              </div>

              {error && (
                <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</div>
              )}

              {loading || !dashboard ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {[1, 2, 3, 4].map((n) => (
                    <div key={n} className="h-28 rounded-lg border border-slate-200 bg-white animate-pulse" />
                  ))}
                </div>
              ) : (
                <>
                  {/* KPI Grid (Single-Elevation Flat Cards) */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
                    {[
                      { label: 'Net Posted Sales', value: formatUSD(dashboard.kpis.netSalesCents), sub: `${dashboard.kpis.orderCount} posted orders` },
                      { label: 'Gross Profit', value: formatUSD(dashboard.kpis.grossProfitCents), sub: 'Net sales minus COGS' },
                      { label: 'Receivables (AR)', value: formatUSD(dashboard.kpis.receivablesCents), sub: 'Customer credit ledger' },
                      { label: 'Payables (AP)', value: formatUSD(dashboard.kpis.payablesCents), sub: 'Supplier goods receipts' },
                      { label: 'Posted Expenses', value: formatUSD(dashboard.kpis.expensesCents), sub: 'Approved & posted to GL' },
                      { label: 'Low Stock Alerts', value: String(dashboard.kpis.lowStockCount), sub: 'Locations below reorder' },
                    ].map((card) => (
                      <div key={card.label} className="rounded-lg border border-slate-200 bg-white p-4">
                        <p className="text-xs font-medium text-slate-500">{card.label}</p>
                        <p className="mt-2 text-xl font-bold font-mono tabular-nums text-slate-900">{card.value}</p>
                        <p className="mt-1 text-[11px] text-slate-500">{card.sub}</p>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="rounded-lg border border-slate-200 bg-white p-5">
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="text-sm font-bold text-slate-900">Low Stock Watchlist</h2>
                        {authUser.permissions.includes('inventory.view') && (
                          <button type="button" onClick={() => setSection('inventory')} className="text-xs font-semibold text-blue-700 hover:underline">
                            Open Inventory
                          </button>
                        )}
                      </div>
                      {dashboard.lowStockRows.length === 0 ? (
                        <p className="text-xs text-slate-500 py-4">All warehouse & branch stock balances are above reorder thresholds.</p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-slate-200 text-slate-500">
                              <tr>
                                <th className="py-2 pr-4 font-semibold">Item</th>
                                <th className="py-2 pr-4 font-semibold">Location</th>
                                <th className="py-2 pl-3 pr-4 font-semibold text-right whitespace-nowrap">Available</th>
                                <th className="py-2 pl-2 font-semibold text-right whitespace-nowrap">Reorder</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {dashboard.lowStockRows.slice(0, 6).map((row, idx) => (
                                <tr key={idx}>
                                  <td className="py-2.5 pr-4 font-medium text-slate-900">{String(row.name)}</td>
                                  <td className="py-2.5 pr-4 text-slate-600">{String(row.location_name)}</td>
                                  <td className="py-2.5 pl-3 pr-4 text-right font-mono tabular-nums text-red-600 font-semibold whitespace-nowrap">{formatQty(Number(row.available_milli))}</td>
                                  <td className="py-2.5 pl-2 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">{formatQty(Number(row.reorder_level_milli))}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    <div className="rounded-lg border border-slate-200 bg-white p-5">
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="text-sm font-bold text-slate-900">Online Fulfillment Queue Summary</h2>
                        {authUser.permissions.includes('orders.online.view') && (
                          <button type="button" onClick={() => setSection('online_orders')} className="text-xs font-semibold text-blue-700 hover:underline">
                            Manage Queue
                          </button>
                        )}
                      </div>
                      {dashboard.onlineQueueCounts.length === 0 ? (
                        <p className="text-xs text-slate-500 py-4">No online orders recorded yet.</p>
                      ) : (
                        <div className="divide-y divide-slate-100 text-xs">
                          {dashboard.onlineQueueCounts.map((q) => (
                            <div key={q.status} className="py-2.5 flex items-center justify-between">
                              <span className="uppercase font-semibold text-slate-700">{q.status.replace('_', ' ')}</span>
                              <span className="font-mono font-bold tabular-nums text-slate-900">{q.count} orders</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {(section === 'products' ||
            section === 'inventory' ||
            section === 'purchasing' ||
            section === 'transfers' ||
            section === 'online_orders' ||
            section === 'sales') && (
            <ErpInventoryAndOps section={section} authUser={authUser} />
          )}

          {(section === 'customers' ||
            section === 'payments' ||
            section === 'expenses' ||
            section === 'accounting' ||
            section === 'reports' ||
            section === 'admin') && (
            <ErpFinanceAndAdmin section={section} authUser={authUser} />
          )}
        </main>
      </div>
    </div>
  );
}
