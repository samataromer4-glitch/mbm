import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Minus,
  Plus,
  Search,
  ShoppingBag,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import type { AuthUserDTO, PublicOrderDTO, PublicProductDTO } from '../domain/types.ts';
import { formatMogadishuTime, formatQty, formatUSD, toQtyMilli } from '../domain/rules.ts';
import { apiRequest } from '../lib/api.ts';
import { MaterialVisual } from './MaterialVisual.tsx';

interface Category {
  id: string;
  name: string;
  slug: string;
}

interface CartItem {
  product: PublicProductDTO;
  unitName: string;
  unitPriceCents: number;
  qtyMilli: number;
}

interface PublicStoreProps {
  authUser: AuthUserDTO | null;
  onOpenAuth: (targetLabel?: string) => void;
  onSwitchWorkspace: (mode: 'erp' | 'pos') => void;
  onLogout: () => void;
}

type StoreView = 'catalog' | 'track' | 'account';

export function PublicStore({
  authUser,
  onOpenAuth,
  onSwitchWorkspace,
  onLogout,
}: PublicStoreProps) {
  const [view, setView] = useState<StoreView>('catalog');
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<PublicProductDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedCategory, setSelectedCategory] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState('name');

  const [detailProduct, setDetailProduct] = useState<PublicProductDTO | null>(null);
  const [detailUnit, setDetailUnit] = useState<string>('');
  const [detailQty, setDetailQty] = useState<string>('1');

  const [cart, setCart] = useState<CartItem[]>([]);
  const [cartOpen, setCartOpen] = useState(false);

  // Checkout state
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custNotes, setCustNotes] = useState('');
  const [submittingCheckout, setSubmittingCheckout] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [activeOrderResult, setActiveOrderResult] = useState<{
    order: PublicOrderDTO;
    zaadInitiation: {
      mode: 'live' | 'sandbox';
      merchantId: string;
      paymentRef: string;
      amountCents: number;
      sandboxSignature?: string;
    };
  } | null>(null);
  const [verifyingZaad, setVerifyingZaad] = useState(false);

  // Order tracking state
  const [trackOrderNum, setTrackOrderNum] = useState('DM-2026-1001');
  const [trackPhone, setTrackPhone] = useState('+252 61 555 0303');
  const [trackedOrder, setTrackedOrder] = useState<PublicOrderDTO | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [trackingLoading, setTrackingLoading] = useState(false);

  // Customer My Orders
  const [myOrders, setMyOrders] = useState<PublicOrderDTO[]>([]);
  const [myOrdersLoading, setMyOrdersLoading] = useState(false);

  useEffect(() => {
    if (authUser && authUser.role === 'customer') {
      if (!custName) setCustName(authUser.fullName);
      if (!custPhone && authUser.phone) setCustPhone(authUser.phone);
    }
  }, [authUser, custName, custPhone]);

  async function fetchCatalog() {
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams();
      if (selectedCategory !== 'all') params.set('category', selectedCategory);
      if (searchQuery.trim()) params.set('search', searchQuery.trim());
      if (sortOrder) params.set('sort', sortOrder);

      const [catRes, prodRes] = await Promise.all([
        apiRequest<{ categories: Category[] }>('/api/store/categories'),
        apiRequest<{ products: PublicProductDTO[] }>(`/api/store/products?${params.toString()}`),
      ]);
      setCategories(catRes.categories);
      setProducts(prodRes.products);
    } catch (err) {
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCategory, sortOrder]);

  async function loadMyOrders() {
    if (!authUser) return;
    setMyOrdersLoading(true);
    try {
      const res = await apiRequest<{ orders: PublicOrderDTO[] }>('/api/store/my-orders');
      setMyOrders(res.orders);
    } catch {
      setMyOrders([]);
    } finally {
      setMyOrdersLoading(false);
    }
  }

  useEffect(() => {
    if (view === 'account' && authUser) {
      loadMyOrders();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, authUser]);

  function openDetail(product: PublicProductDTO) {
    setDetailProduct(product);
    setDetailUnit(product.baseUnit);
    setDetailQty('1');
  }

  function addToCart(product: PublicProductDTO, unitName: string, qtyNum: number) {
    if (!product.inStock) return;
    const alt = product.alternateUnits.find((u) => u.unitName === unitName);
    const unitPriceCents = alt ? alt.salePriceCents : product.salePriceCents;
    const addMilli = toQtyMilli(Math.max(0.5, qtyNum));

    setCart((prev) => {
      const idx = prev.findIndex((i) => i.product.id === product.id && i.unitName === unitName);
      if (idx >= 0) {
        const updated = [...prev];
        updated[idx] = { ...updated[idx], qtyMilli: updated[idx].qtyMilli + addMilli };
        return updated;
      }
      return [...prev, { product, unitName, unitPriceCents, qtyMilli: addMilli }];
    });
    setCartOpen(true);
  }

  function updateCartQty(idx: number, deltaMilli: number) {
    setCart((prev) =>
      prev
        .map((item, i) => (i === idx ? { ...item, qtyMilli: item.qtyMilli + deltaMilli } : item))
        .filter((item) => item.qtyMilli > 0),
    );
  }

  const cartSubtotalCents = cart.reduce(
    (sum, item) => sum + Math.round((item.qtyMilli * item.unitPriceCents) / 1000),
    0,
  );
  const deliveryFeeCents = cart.length === 0 ? 0 : cartSubtotalCents >= 30000 ? 0 : 1500;
  const cartTotalCents = cartSubtotalCents + deliveryFeeCents;

  async function handleCheckoutSubmit(e: FormEvent) {
    e.preventDefault();
    if (cart.length === 0) return;
    setSubmittingCheckout(true);
    setCheckoutError(null);
    try {
      const idempotencyKey = `web-${Date.now()}-${cart.length}-${cartTotalCents}`;
      const res = await apiRequest<{
        order: PublicOrderDTO;
        zaadInitiation: {
          mode: 'live' | 'sandbox';
          merchantId: string;
          paymentRef: string;
          amountCents: number;
          sandboxSignature?: string;
        };
      }>('/api/store/checkout', {
        method: 'POST',
        body: JSON.stringify({
          customerName: custName,
          customerPhone: custPhone,
          deliveryAddress: custAddress,
          notes: custNotes,
          idempotencyKey,
          items: cart.map((c) => ({
            productId: c.product.id,
            unitName: c.unitName,
            qtyMilli: c.qtyMilli,
          })),
        }),
      });
      setActiveOrderResult(res);
      setCart([]);
    } catch (err) {
      setCheckoutError((err as Error).message);
    } finally {
      setSubmittingCheckout(false);
    }
  }

  async function handleSandboxZaadVerify() {
    if (!activeOrderResult?.zaadInitiation.sandboxSignature) return;
    setVerifyingZaad(true);
    setCheckoutError(null);
    try {
      const payload = {
        paymentRef: activeOrderResult.zaadInitiation.paymentRef,
        providerTxId: `ZAAD-TX-${activeOrderResult.zaadInitiation.paymentRef.slice(-6)}`,
        status: 'succeeded' as const,
        amountCents: activeOrderResult.zaadInitiation.amountCents,
      };
      const res = await apiRequest<{ order: PublicOrderDTO }>('/api/integrations/zaad/callback', {
        method: 'POST',
        headers: {
          'x-zaad-signature': activeOrderResult.zaadInitiation.sandboxSignature,
        },
        body: JSON.stringify(payload),
      });
      setActiveOrderResult({ ...activeOrderResult, order: res.order });
      fetchCatalog();
    } catch (err) {
      setCheckoutError((err as Error).message);
    } finally {
      setVerifyingZaad(false);
    }
  }

  async function handleTrackOrder(e: FormEvent) {
    e.preventDefault();
    setTrackingLoading(true);
    setTrackError(null);
    setTrackedOrder(null);
    try {
      const params = new URLSearchParams();
      if (trackPhone.trim()) params.set('phone', trackPhone.trim());
      const res = await apiRequest<{ order: PublicOrderDTO }>(
        `/api/store/orders/${encodeURIComponent(trackOrderNum.trim())}?${params.toString()}`,
      );
      setTrackedOrder(res.order);
    } catch (err) {
      setTrackError((err as Error).message);
    } finally {
      setTrackingLoading(false);
    }
  }

  function handleStaffPortalClick() {
    if (!authUser || authUser.role === 'customer') {
      onOpenAuth('ERP & POS Portal');
      return;
    }
    if (authUser.role === 'cashier') {
      onSwitchWorkspace('pos');
    } else {
      onSwitchWorkspace('erp');
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-[#0F172A]">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-6 py-4">
          {/* Zone 1: Single-line Brand Wordmark & Logo */}
          <button
            type="button"
            onClick={() => setView('catalog')}
            className="flex items-center gap-3 whitespace-nowrap shrink-0 cursor-pointer text-left"
          >
            <img
              src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
              alt="MBM Maasha Allah Building Materials"
              className="h-10 w-auto rounded object-contain bg-white"
            />
            <span className="flex flex-col leading-none">
              <span className="text-base font-bold tracking-tight text-[#0A2E6E]">Maasha Allah</span>
              <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-600">Building Materials</span>
            </span>
          </button>

          {/* Zone 2: 4 Concise Single-Line Nav Links */}
          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600" aria-label="Main navigation">
            <button
              type="button"
              onClick={() => setView('catalog')}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-slate-900 ${view === 'catalog' ? 'text-blue-700 font-semibold' : ''}`}
            >
              Catalog
            </button>
            <button
              type="button"
              onClick={() => setView('track')}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-slate-900 ${view === 'track' ? 'text-blue-700 font-semibold' : ''}`}
            >
              Track Order
            </button>
            <button
              type="button"
              onClick={() => {
                if (!authUser) {
                  onOpenAuth('My Orders');
                } else {
                  setView('account');
                }
              }}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-slate-900 ${view === 'account' ? 'text-blue-700 font-semibold' : ''}`}
            >
              My Orders
            </button>
            <button
              type="button"
              onClick={handleStaffPortalClick}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-slate-900"
            >
              Staff Portal
            </button>
          </nav>

          {/* Zone 3: 1 Primary CTA */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="inline-flex items-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingBag className="w-4 h-4" aria-hidden="true" />
              <span>Cart ({cart.length})</span>
            </button>
          </div>
        </div>

        {/* Mobile navigation row */}
        <div className="flex md:hidden items-center justify-around border-t border-slate-100 px-4 py-2 text-xs font-medium text-slate-600">
          <button type="button" onClick={() => setView('catalog')} className="py-1 px-2 whitespace-nowrap">Catalog</button>
          <button type="button" onClick={() => setView('track')} className="py-1 px-2 whitespace-nowrap">Track Order</button>
          <button type="button" onClick={() => (authUser ? setView('account') : onOpenAuth('My Orders'))} className="py-1 px-2 whitespace-nowrap">My Orders</button>
          <button type="button" onClick={handleStaffPortalClick} className="py-1 px-2 whitespace-nowrap">Staff Portal</button>
        </div>
      </header>

      <main className="flex-1">
        {view === 'catalog' && (
          <>
            {/* Hero Section */}
            <section className="border-b border-slate-200 bg-white">
              <div className="mx-auto grid max-w-7xl grid-cols-1 lg:grid-cols-12 items-stretch gap-8 px-6 py-10 lg:py-14">
                <div className="lg:col-span-6 flex flex-col justify-center">
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#0A2E6E] mb-3">
                    MBM · Maasha Allah Building Materials · Muqdisho
                  </p>
                  <h1 className="text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
                    Build Better, Build Stronger
                  </h1>
                  <p className="mt-4 max-w-xl text-base leading-relaxed text-slate-600">
                    Structural Portland cement, BS 4449 steel rebar, marine plywood, Schedule 40 plumbing, and galvanized roofing supplied directly in USD with ZAAD checkout and site delivery.
                  </p>
                  <div className="mt-7 flex flex-wrap items-center gap-4">
                    <a
                      href="#catalog-grid"
                      className="inline-flex items-center gap-2 rounded-md bg-[#0A2E6E] px-5 py-3 text-sm font-semibold text-white hover:bg-blue-900 transition-colors"
                    >
                      <span>Browse Materials</span>
                      <ArrowRight className="w-4 h-4" aria-hidden="true" />
                    </a>
                    <button
                      type="button"
                      onClick={() => setView('track')}
                      className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
                    >
                      <span>Track Existing Order</span>
                    </button>
                  </div>
                </div>
                <div className="lg:col-span-6">
                  <div className="h-full min-h-[260px] overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
                    <img
                      src="/src/assets/images/hero_construction_yard_1796049754156.jpg"
                      alt="Maasha Allah Building Materials central warehouse with cement pallets, rebar racks, and structural timber"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  </div>
                </div>
              </div>
            </section>

            {/* Catalog Filter & Grid */}
            <section id="catalog-grid" className="mx-auto max-w-7xl px-6 py-10">
              <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between border-b border-slate-200 pb-6">
                <div>
                  <h2 className="text-2xl font-bold text-slate-900">Building Materials Catalog</h2>
                  <p className="text-sm text-slate-500 mt-1">
                    All prices in USD · Live general availability · Bulk unit conversions supported
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      fetchCatalog();
                    }}
                    className="relative"
                  >
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search name or SKU..."
                      aria-label="Search materials by name or SKU"
                      className="w-60 rounded-md border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
                    />
                  </form>

                  <select
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value)}
                    aria-label="Sort catalog"
                    className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 focus:border-blue-700 focus:outline-none"
                  >
                    <option value="name">Sort: A–Z</option>
                    <option value="price_asc">Price: Low to High</option>
                    <option value="price_desc">Price: High to Low</option>
                  </select>
                </div>
              </div>

              {/* Interactive Category Filter Bar */}
              <div className="mt-5 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Material categories">
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedCategory === 'all'}
                  onClick={() => setSelectedCategory('all')}
                  className={`rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors whitespace-nowrap ${
                    selectedCategory === 'all'
                      ? 'bg-slate-900 text-white'
                      : 'bg-white border border-slate-200 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  All Materials
                </button>
                {categories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={selectedCategory === cat.slug}
                    onClick={() => setSelectedCategory(cat.slug)}
                    className={`rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors whitespace-nowrap ${
                      selectedCategory === cat.slug
                        ? 'bg-slate-900 text-white'
                        : 'bg-white border border-slate-200 text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {cat.name}
                  </button>
                ))}
              </div>

              {loadError && (
                <div role="alert" className="mt-6 rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                  {loadError}
                </div>
              )}

              {loading ? (
                <div className="mt-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <div key={n} className="h-96 rounded-lg border border-slate-200 bg-white animate-pulse" />
                  ))}
                </div>
              ) : products.length === 0 ? (
                <div className="mt-10 rounded-lg border border-slate-200 bg-white p-12 text-center">
                  <p className="text-base font-semibold text-slate-900">No matching construction materials found</p>
                  <p className="mt-1 text-sm text-slate-500">Try clearing your search or selecting All Materials.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setSelectedCategory('all');
                      fetchCatalog();
                    }}
                    className="mt-4 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white"
                  >
                    Reset Filters
                  </button>
                </div>
              ) : (
                <div className="mt-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                  {products.map((product) => (
                    <article
                      key={product.id}
                      className="group flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white transition-all duration-150 hover:-translate-y-0.5 hover:shadow-md"
                    >
                      <MaterialVisual
                        imageUrl={product.imageUrl}
                        alt={product.name}
                        sku={product.sku}
                        categoryName={product.categoryName}
                      />
                      <div className="flex flex-1 flex-col p-5">
                        {/* Clean unboxed metadata (Zero-Pill Rule) */}
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <span className="font-mono">{product.sku}</span>
                          <span aria-hidden="true">·</span>
                          <span>{product.categoryName}</span>
                        </div>

                        <h3 className="mt-2 text-base font-semibold text-slate-900 leading-snug">
                          {product.name}
                        </h3>
                        <p className="mt-1.5 text-sm text-slate-600 line-clamp-2 flex-1">
                          {product.description}
                        </p>

                        <div className="mt-4 flex items-baseline justify-between border-t border-slate-100 pt-4">
                          <div>
                            <span className="text-lg font-bold font-mono tabular-nums text-slate-900">
                              {formatUSD(product.salePriceCents)}
                            </span>
                            <span className="ml-1 text-xs text-slate-500">/ {product.baseUnit}</span>
                          </div>
                          <span
                            className={`text-xs font-semibold ${
                              product.inStock ? 'text-emerald-700' : 'text-red-600'
                            }`}
                          >
                            {product.inStock ? 'In stock' : 'Unavailable'}
                          </span>
                        </div>

                        <div className="mt-4 grid grid-cols-2 gap-2.5">
                          <button
                            type="button"
                            onClick={() => openDetail(product)}
                            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                          >
                            Details & Units
                          </button>
                          <button
                            type="button"
                            disabled={!product.inStock}
                            onClick={() => addToCart(product, product.baseUnit, 1)}
                            className="rounded-md bg-blue-700 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500"
                          >
                            Add to Cart
                          </button>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {/* Order Tracking View */}
        {view === 'track' && (
          <section className="mx-auto max-w-3xl px-6 py-12">
            <h1 className="text-2xl font-bold text-slate-900">Track Online Order</h1>
            <p className="mt-1 text-sm text-slate-600">
              Enter your order number and the phone number used at checkout to verify ownership and inspect live fulfillment status.
            </p>

            <form
              onSubmit={handleTrackOrder}
              className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-lg border border-slate-200 bg-white p-5"
            >
              <div>
                <label htmlFor="track-order-num" className="block text-xs font-medium text-slate-700 mb-1">
                  Order Number
                </label>
                <input
                  id="track-order-num"
                  required
                  value={trackOrderNum}
                  onChange={(e) => setTrackOrderNum(e.target.value)}
                  placeholder="DM-2026-1001"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm"
                />
              </div>
              <div>
                <label htmlFor="track-phone" className="block text-xs font-medium text-slate-700 mb-1">
                  Checkout Phone
                </label>
                <input
                  id="track-phone"
                  required
                  value={trackPhone}
                  onChange={(e) => setTrackPhone(e.target.value)}
                  placeholder="+252 61 555 0303"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm"
                />
              </div>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={trackingLoading}
                  className="w-full rounded-md bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                >
                  {trackingLoading ? 'Checking...' : 'Check Status'}
                </button>
              </div>
            </form>

            {trackError && (
              <div role="alert" className="mt-4 rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                {trackError}
              </div>
            )}

            {trackedOrder && (
              <div className="mt-6 rounded-lg border border-slate-200 bg-white p-6">
                <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
                  <div>
                    <p className="text-xs font-mono text-slate-500">Order {trackedOrder.orderNumber}</p>
                    <h2 className="text-lg font-bold text-slate-900 mt-0.5">
                      Status: <span className="uppercase text-blue-700">{trackedOrder.status.replace('_', ' ')}</span>
                    </h2>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Total Paid (USD)</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-900">
                      {formatUSD(trackedOrder.totalCents)}
                    </p>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                  <div>
                    <p className="text-xs text-slate-500">Recipient</p>
                    <p className="font-medium text-slate-900">{trackedOrder.customerName}</p>
                    <p className="text-slate-600 font-mono text-xs">{trackedOrder.customerPhone}</p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-500">Delivery Address</p>
                    <p className="text-slate-800">{trackedOrder.deliveryAddress}</p>
                  </div>
                </div>

                <div className="mt-5 border-t border-slate-200 pt-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Items</h3>
                  <ul className="divide-y divide-slate-100 text-sm">
                    {trackedOrder.items.map((item, i) => (
                      <li key={i} className="flex items-center justify-between py-2">
                        <span>
                          {item.productName} ({formatQty(item.qtyMilli)} {item.unitName})
                        </span>
                        <span className="font-mono tabular-nums font-medium">
                          {formatUSD(item.lineTotalCents)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-5 border-t border-slate-200 pt-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-2">Status Timeline</h3>
                  <ul className="space-y-2 text-xs text-slate-600">
                    {trackedOrder.statusHistory.map((h, i) => (
                      <li key={i} className="flex items-center justify-between">
                        <span>
                          <strong className="uppercase text-slate-800">{h.newStatus}</strong>
                          {h.reason ? ` — ${h.reason}` : ''}
                        </span>
                        <span className="font-mono">{formatMogadishuTime(h.createdAt)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Customer Account / My Orders */}
        {view === 'account' && authUser && (
          <section className="mx-auto max-w-4xl px-6 py-12">
            <div className="flex items-center justify-between border-b border-slate-200 pb-5">
              <div>
                <h1 className="text-2xl font-bold text-slate-900">Customer Account</h1>
                <p className="text-sm text-slate-600 mt-1">
                  {authUser.fullName} · {authUser.email}
                </p>
              </div>
              <button
                type="button"
                onClick={onLogout}
                className="rounded-md border border-slate-300 px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Sign Out
              </button>
            </div>

            <h2 className="mt-6 text-lg font-semibold text-slate-900">Your Online Orders</h2>
            {myOrdersLoading ? (
              <p className="mt-4 text-sm text-slate-500">Loading order history...</p>
            ) : myOrders.length === 0 ? (
              <div className="mt-4 rounded-lg border border-slate-200 bg-white p-8 text-center">
                <p className="text-sm text-slate-600">No online orders linked to this customer account yet.</p>
                <button
                  type="button"
                  onClick={() => setView('catalog')}
                  className="mt-3 rounded-md bg-blue-700 px-4 py-2 text-sm font-semibold text-white"
                >
                  Browse Catalog
                </button>
              </div>
            ) : (
              <div className="mt-4 space-y-4">
                {myOrders.map((ord) => (
                  <div key={ord.orderNumber} className="rounded-lg border border-slate-200 bg-white p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3 text-sm">
                        <span className="font-mono font-bold text-slate-900">{ord.orderNumber}</span>
                        <span className="text-slate-400">·</span>
                        <span className="uppercase font-semibold text-blue-700">{ord.status.replace('_', ' ')}</span>
                        <span className="text-slate-400">·</span>
                        <span className="text-slate-500">{formatMogadishuTime(ord.createdAt)}</span>
                      </div>
                      <span className="font-mono font-bold tabular-nums text-slate-900">
                        {formatUSD(ord.totalCents)}
                      </span>
                    </div>
                    <p className="mt-2 text-xs text-slate-600">
                      Delivery: {ord.deliveryAddress} · Payment Ref: <span className="font-mono">{ord.paymentRef}</span> ({ord.paymentStatus})
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200 bg-white py-8 px-6">
        <div className="mx-auto flex max-w-7xl flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500">
          <div className="flex items-center gap-3">
            <img
              src="/assets/aistudio/WhatsApp_Image_2026-11-30_at_18.00.41_966f7ffb.jpeg"
              alt="MBM Maasha Allah Building Materials"
              className="h-8 w-auto rounded object-contain"
            />
            <p>Maasha Allah Building Materials (MBM) · Build Better, Build Stronger · Muqdisho · USD Only</p>
          </div>
          <div className="flex items-center gap-4">
            <button type="button" onClick={() => setView('track')} className="hover:text-slate-900">Track Order</button>
            <button type="button" onClick={handleStaffPortalClick} className="hover:text-slate-900">
              {authUser && authUser.role !== 'customer' ? `Open ${authUser.role === 'cashier' ? 'POS' : 'ERP'} (${authUser.roleName})` : 'Staff Sign In'}
            </button>
          </div>
        </div>
      </footer>

      {/* Product Detail Modal */}
      {detailProduct && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pdp-title"
        >
          <div className="w-full max-w-2xl overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <span className="font-mono text-xs text-slate-500">{detailProduct.sku} · {detailProduct.categoryName}</span>
              <button
                type="button"
                onClick={() => setDetailProduct(null)}
                aria-label="Close product details"
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2">
              <MaterialVisual
                imageUrl={detailProduct.imageUrl}
                alt={detailProduct.name}
                sku={detailProduct.sku}
                categoryName={detailProduct.categoryName}
                className="h-full min-h-[240px]"
              />
              <div className="p-6 flex flex-col justify-between">
                <div>
                  <h2 id="pdp-title" className="text-xl font-bold text-slate-900">{detailProduct.name}</h2>
                  <p className="mt-2 text-sm text-slate-600 leading-relaxed">{detailProduct.description}</p>
                  <p className={`mt-3 text-xs font-semibold ${detailProduct.inStock ? 'text-emerald-700' : 'text-red-600'}`}>
                    {detailProduct.inStock ? 'Available for order' : 'Currently out of stock'}
                  </p>

                  <div className="mt-5 space-y-3">
                    <div>
                      <label htmlFor="pdp-unit" className="block text-xs font-medium text-slate-700 mb-1">Unit</label>
                      <select
                        id="pdp-unit"
                        value={detailUnit}
                        onChange={(e) => setDetailUnit(e.target.value)}
                        className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                      >
                        <option value={detailProduct.baseUnit}>
                          {detailProduct.baseUnit} — {formatUSD(detailProduct.salePriceCents)}
                        </option>
                        {detailProduct.alternateUnits.map((au) => (
                          <option key={au.id} value={au.unitName}>
                            {au.unitName} — {formatUSD(au.salePriceCents)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="pdp-qty" className="block text-xs font-medium text-slate-700 mb-1">Quantity</label>
                      <input
                        id="pdp-qty"
                        type="number"
                        min="0.5"
                        step="0.5"
                        value={detailQty}
                        onChange={(e) => setDetailQty(e.target.value)}
                        className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!detailProduct.inStock}
                  onClick={() => {
                    const q = Number(detailQty) || 1;
                    addToCart(detailProduct, detailUnit, q);
                    setDetailProduct(null);
                  }}
                  className="mt-6 w-full rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500"
                >
                  Add to Cart
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Slide-over Cart & ZAAD Checkout Drawer */}
      {cartOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cart-drawer-title"
        >
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <h2 id="cart-drawer-title" className="text-lg font-bold text-slate-900">
                {activeOrderResult ? 'Order & ZAAD Payment' : `Your Cart (${cart.length})`}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setCartOpen(false);
                  if (activeOrderResult) setActiveOrderResult(null);
                }}
                aria-label="Close cart drawer"
                className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {activeOrderResult ? (
                <div className="space-y-5">
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      {activeOrderResult.order.status === 'paid' ? (
                        <CheckCircle2 className="w-5 h-5 text-emerald-600" aria-hidden="true" />
                      ) : (
                        <Truck className="w-5 h-5 text-blue-700" aria-hidden="true" />
                      )}
                      <span>Order {activeOrderResult.order.orderNumber}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-600">
                      Current Status:{' '}
                      <strong className="uppercase text-slate-900">
                        {activeOrderResult.order.status.replace('_', ' ')}
                      </strong>
                    </p>
                    <p className="mt-1 text-xs font-mono text-slate-600">
                      ZAAD Ref: {activeOrderResult.zaadInitiation.paymentRef}
                    </p>
                    <p className="mt-1 text-sm font-bold font-mono tabular-nums text-slate-900">
                      Total: {formatUSD(activeOrderResult.order.totalCents)}
                    </p>
                  </div>

                  {checkoutError && (
                    <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                      {checkoutError}
                    </div>
                  )}

                  {activeOrderResult.order.status === 'pending_payment' && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-3">
                      <p className="text-xs font-semibold text-amber-900">
                        ZAAD Merchant Verification ({activeOrderResult.zaadInitiation.mode.toUpperCase()} MODE)
                      </p>
                      <p className="text-xs text-amber-800 leading-relaxed">
                        Orders remain Pending Payment until the server verifies a signed ZAAD provider callback. In sandbox mode, trigger the signed server callback below to complete payment & reserve stock atomically.
                      </p>
                      {activeOrderResult.zaadInitiation.sandboxSignature && (
                        <button
                          type="button"
                          disabled={verifyingZaad}
                          onClick={handleSandboxZaadVerify}
                          className="w-full rounded-md bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                        >
                          {verifyingZaad ? 'Verifying Signature...' : 'Verify ZAAD Payment (Sandbox Callback)'}
                        </button>
                      )}
                    </div>
                  )}

                  {activeOrderResult.order.status === 'paid' && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 space-y-2">
                      <p className="text-sm font-semibold text-emerald-900">
                        ZAAD Payment Verified & Stock Reserved
                      </p>
                      <p className="text-xs text-emerald-800">
                        Provider Transaction: <span className="font-mono">{activeOrderResult.order.providerTxId}</span>
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setTrackOrderNum(activeOrderResult.order.orderNumber);
                          setTrackPhone(activeOrderResult.order.customerPhone);
                          setTrackedOrder(activeOrderResult.order);
                          setCartOpen(false);
                          setActiveOrderResult(null);
                          setView('track');
                        }}
                        className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-900 underline"
                      >
                        View Order in Tracking Portal
                      </button>
                    </div>
                  )}
                </div>
              ) : cart.length === 0 ? (
                <div className="py-12 text-center">
                  <p className="text-sm font-medium text-slate-700">Your cart is empty.</p>
                  <p className="mt-1 text-xs text-slate-500">Add cement, rebar, plywood, or plumbing items from the catalog.</p>
                </div>
              ) : (
                <div className="space-y-6">
                  <ul className="divide-y divide-slate-200">
                    {cart.map((item, idx) => (
                      <li key={`${item.product.id}-${item.unitName}`} className="py-3 flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold text-slate-900 truncate">{item.product.name}</p>
                          <p className="text-xs text-slate-500">
                            {formatUSD(item.unitPriceCents)} / {item.unitName}
                          </p>
                          <div className="mt-2 flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => updateCartQty(idx, -1000)}
                              aria-label={`Decrease ${item.product.name} quantity`}
                              className="rounded border border-slate-300 p-1 text-slate-600 hover:bg-slate-50"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </button>
                            <span className="font-mono text-xs tabular-nums px-1">
                              {formatQty(item.qtyMilli)} {item.unitName}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateCartQty(idx, 1000)}
                              aria-label={`Increase ${item.product.name} quantity`}
                              className="rounded border border-slate-300 p-1 text-slate-600 hover:bg-slate-50"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => updateCartQty(idx, -item.qtyMilli)}
                              aria-label={`Remove ${item.product.name}`}
                              className="ml-2 text-slate-400 hover:text-red-600"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                        <span className="font-mono text-sm font-semibold tabular-nums text-slate-900">
                          {formatUSD(Math.round((item.qtyMilli * item.unitPriceCents) / 1000))}
                        </span>
                      </li>
                    ))}
                  </ul>

                  <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5 text-sm space-y-1.5">
                    <div className="flex justify-between text-slate-600">
                      <span>Subtotal</span>
                      <span className="font-mono tabular-nums">{formatUSD(cartSubtotalCents)}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Site Delivery (Free ≥ $300.00)</span>
                      <span className="font-mono tabular-nums">
                        {deliveryFeeCents === 0 ? 'FREE' : formatUSD(deliveryFeeCents)}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-200 pt-2 font-bold text-slate-900">
                      <span>Total (USD)</span>
                      <span className="font-mono tabular-nums">{formatUSD(cartTotalCents)}</span>
                    </div>
                  </div>

                  {checkoutError && (
                    <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                      {checkoutError}
                    </div>
                  )}

                  <form onSubmit={handleCheckoutSubmit} className="space-y-3 border-t border-slate-200 pt-4">
                    <h3 className="text-sm font-semibold text-slate-900">Delivery & ZAAD Checkout</h3>
                    <div>
                      <label htmlFor="co-name" className="block text-xs font-medium text-slate-700 mb-1">Full Name</label>
                      <input
                        id="co-name"
                        required
                        value={custName}
                        onChange={(e) => setCustName(e.target.value)}
                        placeholder="e.g. Amina Hassan"
                        className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="co-phone" className="block text-xs font-medium text-slate-700 mb-1">ZAAD / Mobile Phone</label>
                      <input
                        id="co-phone"
                        required
                        value={custPhone}
                        onChange={(e) => setCustPhone(e.target.value)}
                        placeholder="+252 61 555 0303"
                        className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="co-address" className="block text-xs font-medium text-slate-700 mb-1">Delivery Site Address</label>
                      <input
                        id="co-address"
                        required
                        value={custAddress}
                        onChange={(e) => setCustAddress(e.target.value)}
                        placeholder="District, Street, Landmark"
                        className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label htmlFor="co-notes" className="block text-xs font-medium text-slate-700 mb-1">Delivery Notes (Optional)</label>
                      <input
                        id="co-notes"
                        value={custNotes}
                        onChange={(e) => setCustNotes(e.target.value)}
                        placeholder="Gate access or crane timing"
                        className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submittingCheckout}
                      className="w-full rounded-md bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                    >
                      {submittingCheckout ? 'Initiating ZAAD Order...' : `Checkout via ZAAD (${formatUSD(cartTotalCents)})`}
                    </button>
                  </form>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
