import express from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  attachAuthMiddleware,
  getClientIp,
  invalidateSession,
  LoginRateLimiter,
  loginWithCredentials,
  requireAuth,
  requirePermission,
  verifyConstantTimeToken,
  type AuthenticatedRequest,
} from './auth.ts';
import {
  bootstrapInitialOwner,
  COMPANY_ID,
  hashPassword,
  hasOwnerAccount,
  newId,
  OwnerBootstrapError,
} from './db.ts';
import {
  getCustomerOutstandingCents,
  nextSequenceNumber,
  postBalancedJournal,
  reverseJournalEntry,
  writeAuditLog,
} from './services/accountingAndAudit.ts';
import {
  advanceOnlineOrderStatus,
  createOnlineCheckout,
  getPublicOrderWithOwnership,
  getPublicProduct,
  listErpOnlineOrders,
  listMyOrders,
  listPublicCategories,
  listPublicProducts,
  processZaadCallback,
} from './services/storeAndOrders.ts';
import {
  addCashSessionMovement,
  closePosSession,
  createTransfer,
  getDashboardAndReports,
  getSaleReceipt,
  openPosSession,
  postPosSale,
  postStockAdjustment,
  processPosReturn,
  receiveGoodsReceipt,
  recordCustomerPayment,
  transitionExpense,
  transitionTransfer,
} from './services/posAndErp.ts';
import { getZaadConfig } from './zaadAdapter.ts';

export interface CreateAppOptions {
  rateLimiter?: LoginRateLimiter;
}

export function createApp(db: DatabaseSync, options: CreateAppOptions = {}) {
  const app = express();
  const rateLimiter = options.rateLimiter ?? new LoginRateLimiter();

  app.use(express.json({ limit: '1mb' }));
  app.use(attachAuthMiddleware(db));

  // Health
  app.get('/api/health', (_req, res) => {
    const zaad = getZaadConfig();
    res.json({ status: 'ok', currency: 'USD', timezone: 'Africa/Mogadishu', zaadMode: zaad.mode });
  });

  // ---------------------------------------------------------------------------
  // Auth & Session Routes
  // ---------------------------------------------------------------------------
  function getConfiguredSetupToken(): string {
    return (process.env.INITIAL_OWNER_SETUP_TOKEN || '').trim();
  }

  function readProvidedSetupToken(req: express.Request): string {
    const headerVal = req.headers['x-owner-setup-token'];
    if (typeof headerVal === 'string' && headerVal.trim()) {
      return headerVal.trim();
    }
    if (typeof req.body?.setupToken === 'string' && req.body.setupToken.trim()) {
      return req.body.setupToken.trim();
    }
    return '';
  }

  app.get('/api/auth/bootstrap-status', (req, res) => {
    const configuredSecret = getConfiguredSetupToken();
    const providedToken = readProvidedSetupToken(req);
    if (!configuredSecret || !verifyConstantTimeToken(providedToken, configuredSecret)) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'Bootstrap status is unavailable.' });
      return;
    }
    res.json({ needsOwnerBootstrap: !hasOwnerAccount(db) });
  });

  app.post('/api/auth/bootstrap-owner', (req, res) => {
    const configuredSecret = getConfiguredSetupToken();
    if (!configuredSecret) {
      res.status(403).json({
        code: 'BOOTSTRAP_DISABLED',
        message: 'Initial owner bootstrap endpoint is disabled.',
      });
      return;
    }

    const clientIp = getClientIp(req);
    const limit = rateLimiter.check(clientIp, typeof req.body?.email === 'string' ? req.body.email : undefined);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds ?? 60));
      res.status(429).json({
        code: 'RATE_LIMITED',
        message: 'Too many authentication attempts. Please wait and try again.',
      });
      return;
    }

    const providedToken = readProvidedSetupToken(req);
    if (!verifyConstantTimeToken(providedToken, configuredSecret)) {
      rateLimiter.recordFailure(clientIp);
      res.status(403).json({
        code: 'INVALID_SETUP_TOKEN',
        message: 'Valid initial owner setup token is required.',
      });
      return;
    }

    if (hasOwnerAccount(db)) {
      res.status(409).json({
        code: 'OWNER_EXISTS',
        message: 'Initial owner setup has already been completed.',
      });
      return;
    }

    const schema = z.object({
      fullName: z.string().min(2).max(120),
      email: z.string().email(),
      phone: z.string().min(6).max(30).optional().or(z.literal('')),
      password: z.string().min(10).max(128),
      mfaPin: z.string().min(6).max(12).optional(),
      secondaryPin: z.string().min(6).max(12).optional(),
    });
    const parsed = schema.safeParse(req.body);
    const pin = parsed.success ? (parsed.data.secondaryPin ?? parsed.data.mfaPin ?? '') : '';
    if (!parsed.success || !pin) {
      rateLimiter.recordFailure(clientIp);
      res.status(400).json({
        code: 'VALIDATION_ERROR',
        message: 'Provide a valid name, email, strong password (10+ chars with upper, lower, number, symbol), and 6-12 digit Secondary Verification PIN.',
      });
      return;
    }

    try {
      bootstrapInitialOwner(db, {
        fullName: parsed.data.fullName,
        email: parsed.data.email,
        phone: parsed.data.phone || undefined,
        password: parsed.data.password,
        mfaPin: pin,
      });
      const loginRes = loginWithCredentials(db, parsed.data.email, parsed.data.password, pin);
      if ('error' in loginRes) {
        res.status(500).json({ code: 'BOOTSTRAP_LOGIN_ERROR', message: 'Owner created, please sign in.' });
        return;
      }
      rateLimiter.resetAccount(clientIp, parsed.data.email);
      res.status(201).json(loginRes);
    } catch (err) {
      if (err instanceof OwnerBootstrapError) {
        res.status(err.status).json({ code: err.code, message: err.message });
        return;
      }
      res.status(400).json({ code: 'BOOTSTRAP_ERROR', message: (err as Error).message });
    }
  });

  const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(1).max(128),
    mfaPin: z.string().max(24).optional(),
    secondaryPin: z.string().max(24).optional(),
  });

  app.post('/api/auth/login', (req, res) => {
    const clientIp = getClientIp(req);
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email : undefined;
    const limit = rateLimiter.check(clientIp, rawEmail);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds ?? 60));
      writeAuditLog(db, {
        actorId: null,
        actorName: rawEmail?.trim().toLowerCase() || clientIp,
        action: 'LOGIN_RATE_LIMITED',
        recordType: 'auth',
        recordId: clientIp,
        afterObj: { email: rawEmail?.trim().toLowerCase() ?? null },
      });
      res.status(429).json({
        code: 'RATE_LIMITED',
        message: 'Too many failed login attempts. Please wait before trying again.',
      });
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      rateLimiter.recordFailure(clientIp, rawEmail);
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Valid email and password required.' });
      return;
    }

    const secondaryPin = parsed.data.secondaryPin ?? parsed.data.mfaPin;
    const result = loginWithCredentials(db, parsed.data.email, parsed.data.password, secondaryPin);
    if ('error' in result) {
      // Count invalid password or invalid Secondary Verification PIN toward rate limiter; allow initial 2-step prompt
      if (!result.mfaRequired || Boolean(secondaryPin?.trim())) {
        rateLimiter.recordFailure(clientIp, parsed.data.email);
      }
      res.status(result.mfaRequired ? 403 : 401).json({
        code: result.mfaRequired ? 'MFA_REQUIRED' : 'INVALID_CREDENTIALS',
        message: result.error,
        mfaRequired: Boolean(result.mfaRequired),
      });
      return;
    }

    rateLimiter.resetAccount(clientIp, parsed.data.email);
    res.json(result);
  });

  app.post('/api/auth/register-customer', (req, res) => {
    const clientIp = getClientIp(req);
    const limit = rateLimiter.check(clientIp);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds ?? 60));
      res.status(429).json({ code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' });
      return;
    }

    const schema = z.object({
      fullName: z.string().min(2).max(120),
      phone: z.string().min(6).max(30),
      email: z.string().email(),
      password: z.string().min(8).max(128),
      address: z.string().min(4).max(300),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid registration details.' });
      return;
    }
    const existing = db.prepare(`SELECT id FROM users WHERE lower(email) = lower(?)`).get(parsed.data.email);
    if (existing) {
      res.status(409).json({ code: 'EMAIL_EXISTS', message: 'Email is already registered.' });
      return;
    }
    const now = new Date().toISOString();
    const custId = newId();
    const userId = newId();
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare(`
        INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
      `).run(custId, COMPANY_ID, parsed.data.fullName.trim(), parsed.data.phone.trim(), parsed.data.email.trim().toLowerCase(), parsed.data.address.trim(), now);
      db.prepare(`
        INSERT INTO users (id, company_id, email, full_name, phone, password_hash, role_id, mfa_enabled, customer_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'role-customer', 0, ?, ?)
      `).run(userId, COMPANY_ID, parsed.data.email.trim().toLowerCase(), parsed.data.fullName.trim(), parsed.data.phone.trim(), hashPassword(parsed.data.password), custId, now);
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      res.status(400).json({ code: 'REGISTER_FAILED', message: (err as Error).message });
      return;
    }
    const loginRes = loginWithCredentials(db, parsed.data.email, parsed.data.password);
    if ('error' in loginRes) {
      res.status(500).json({ code: 'REGISTER_LOGIN_FAILED', message: 'Account created, please sign in.' });
      return;
    }
    res.status(201).json(loginRes);
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.authUser, mfaVerified: req.mfaVerified });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthenticatedRequest, res) => {
    if (req.authToken) {
      invalidateSession(db, req.authToken);
    }
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Public Online Storefront API (Strict Public DTOs ONLY)
  // ---------------------------------------------------------------------------
  app.get('/api/store/categories', (_req, res) => {
    res.json({ categories: listPublicCategories(db) });
  });

  app.get('/api/store/products', (req, res) => {
    const categorySlug = typeof req.query.category === 'string' ? req.query.category : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const sort = typeof req.query.sort === 'string' ? req.query.sort : undefined;
    res.json({ products: listPublicProducts(db, { categorySlug, search, sort }) });
  });

  app.get('/api/store/products/:id', (req, res) => {
    const product = getPublicProduct(db, req.params.id);
    if (!product) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'Product not found.' });
      return;
    }
    res.json({ product });
  });

  app.post('/api/store/checkout', (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      customerName: z.string().min(2).max(120),
      customerPhone: z.string().min(6).max(30),
      deliveryAddress: z.string().min(4).max(300),
      notes: z.string().max(400).optional(),
      idempotencyKey: z.string().max(120).optional(),
      items: z.array(z.object({
        productId: z.string().min(1),
        unitName: z.string().optional(),
        qtyMilli: z.number().int().positive(),
      })).min(1),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Please provide valid delivery details and cart items.' });
      return;
    }
    try {
      const result = createOnlineCheckout(db, parsed.data, req.authUser);
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ code: 'CHECKOUT_ERROR', message: (err as Error).message });
    }
  });

  app.get('/api/store/orders/:orderNumber', (req: AuthenticatedRequest, res) => {
    const phone = typeof req.query.phone === 'string' ? req.query.phone : undefined;
    try {
      const order = getPublicOrderWithOwnership(db, req.params.orderNumber, phone, req.authUser);
      res.json({ order });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('Access denied') ? 403 : 404).json({ code: 'ORDER_ACCESS_ERROR', message: msg });
    }
  });

  app.get('/api/store/my-orders', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.authUser?.customerId) {
      res.json({ orders: [] });
      return;
    }
    res.json({ orders: listMyOrders(db, req.authUser.customerId) });
  });

  // ---------------------------------------------------------------------------
  // ZAAD Merchant Callback (Server-Side Signature Verified)
  // ---------------------------------------------------------------------------
  app.post('/api/integrations/zaad/callback', (req, res) => {
    const schema = z.object({
      paymentRef: z.string().min(3),
      providerTxId: z.string().min(3),
      status: z.enum(['succeeded', 'failed', 'cancelled']),
      amountCents: z.number().int().nonnegative(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'INVALID_CALLBACK_PAYLOAD', message: 'Malformed ZAAD callback payload.' });
      return;
    }
    const sigHeader = typeof req.headers['x-zaad-signature'] === 'string' ? req.headers['x-zaad-signature'] : undefined;
    const rawBody = JSON.stringify(parsed.data);
    try {
      const result = processZaadCallback(db, rawBody, parsed.data, sigHeader);
      res.json(result);
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('signature') ? 401 : 400).json({ code: 'ZAAD_CALLBACK_ERROR', message: msg });
    }
  });

  // ---------------------------------------------------------------------------
  // POS Routes (Authenticated Cashier / Supervisor on Assigned Branch & Terminal)
  // ---------------------------------------------------------------------------
  app.get('/api/pos/context', requirePermission('sales.pos.create'), (req: AuthenticatedRequest, res) => {
    const actor = req.authUser!;
    const allTerminals = db.prepare(`
      SELECT t.*, b.name as branch_name, b.code as branch_code, sl.name as location_name
      FROM pos_terminals t
      JOIN branches b ON b.id = t.branch_id
      JOIN stock_locations sl ON sl.id = t.stock_location_id
      WHERE t.company_id = ? AND t.is_active = 1
    `).all(COMPANY_ID) as Array<{ id: string; branch_id: string; stock_location_id: string }>;

    const allowedTerminals =
      actor.role === 'owner' || actor.role === 'admin'
        ? allTerminals
        : allTerminals.filter((t) => actor.terminalIds.includes(t.id) && actor.branchIds.includes(t.branch_id));

    const openSessions = db.prepare(`
      SELECT ps.*, t.code as terminal_code, t.name as terminal_name, b.name as branch_name, u.full_name as cashier_name
      FROM pos_sessions ps
      JOIN pos_terminals t ON t.id = ps.terminal_id
      JOIN branches b ON b.id = ps.branch_id
      JOIN users u ON u.id = ps.cashier_id
      WHERE ps.company_id = ? AND ps.status = 'open'
    `).all(COMPANY_ID) as Array<{ terminal_id: string }>;

    const scopedSessions = openSessions.filter((s) => allowedTerminals.some((t) => t.id === s.terminal_id));

    const products = db.prepare(`
      SELECT p.id, p.sku, p.barcode, p.name, p.base_unit, p.sale_price_cents, c.name as category_name
      FROM products p
      JOIN categories c ON c.id = p.category_id
      WHERE p.company_id = ? AND p.is_active = 1
      ORDER BY p.name ASC
    `).all(COMPANY_ID) as Array<Record<string, unknown>>;

    const balances = db.prepare(`
      SELECT product_id, location_id, quantity_on_hand_milli, quantity_reserved_milli,
             (quantity_on_hand_milli - quantity_reserved_milli) as available_milli
      FROM stock_balances WHERE company_id = ?
    `).all(COMPANY_ID) as Array<{ product_id: string; location_id: string; available_milli: number }>;

    const altUnits = db.prepare(`SELECT * FROM product_units`).all() as Array<{ product_id: string }>;

    const productsWithStock = products.map((p) => {
      const stockByLoc: Record<string, number> = {};
      for (const b of balances) {
        if (b.product_id === p.id) stockByLoc[b.location_id] = b.available_milli;
      }
      return {
        ...p,
        stockByLocation: stockByLoc,
        alternateUnits: altUnits.filter((u) => u.product_id === p.id),
      };
    });

    const customers = db.prepare(`
      SELECT c.*,
             COALESCE((SELECT SUM(debit_cents) - SUM(credit_cents) FROM customer_ledger_entries cle WHERE cle.customer_id = c.id), 0) as outstanding_cents
      FROM customers c
      WHERE c.company_id = ? AND c.is_active = 1
      ORDER BY c.name ASC
    `).all(COMPANY_ID);

    res.json({ terminals: allowedTerminals, openSessions: scopedSessions, products: productsWithStock, customers });
  });

  app.post('/api/pos/sessions/open', requirePermission('sales.pos.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({ terminalId: z.string().min(1), openingCashCents: z.number().int().nonnegative() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid terminal or opening cash.' });
      return;
    }
    try {
      const session = openPosSession(db, req.authUser!, parsed.data.terminalId, parsed.data.openingCashCents);
      res.status(201).json({ session });
    } catch (err) {
      res.status(403).json({ code: 'POS_SESSION_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/pos/sessions/:id/movement', requirePermission('sales.pos.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      direction: z.enum(['in', 'out']),
      amountCents: z.number().int().positive(),
      reason: z.string().min(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid cash movement.' });
      return;
    }
    try {
      const session = addCashSessionMovement(db, req.authUser!, req.params.id, parsed.data.direction, parsed.data.amountCents, parsed.data.reason);
      res.json({ session });
    } catch (err) {
      res.status(400).json({ code: 'POS_MOVEMENT_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/pos/sessions/:id/close', requirePermission('sales.pos.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({ countedCashCents: z.number().int().nonnegative(), notes: z.string().optional() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Counted cash amount required.' });
      return;
    }
    try {
      const session = closePosSession(db, req.authUser!, req.params.id, parsed.data.countedCashCents, parsed.data.notes);
      res.json({ session });
    } catch (err) {
      res.status(400).json({ code: 'POS_CLOSE_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/pos/sales', requirePermission('sales.pos.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      sessionId: z.string().min(1),
      customerId: z.string().nullable().optional(),
      discountCents: z.number().int().nonnegative().optional(),
      cashPaidCents: z.number().int().nonnegative().optional(),
      zaadPaidCents: z.number().int().nonnegative().optional(),
      zaadReference: z.string().optional(),
      creditCents: z.number().int().nonnegative().optional(),
      items: z.array(z.object({
        productId: z.string().min(1),
        unitName: z.string().optional(),
        qtyMilli: z.number().int().positive(),
        lineDiscountCents: z.number().int().nonnegative().optional(),
      })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid POS sale payload.' });
      return;
    }
    try {
      const receipt = postPosSale(db, req.authUser!, parsed.data);
      res.status(201).json({ receipt });
    } catch (err) {
      res.status(400).json({ code: 'POS_SALE_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/pos/returns', requirePermission('sales.refund'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      saleId: z.string().min(1),
      disposition: z.enum(['restock', 'damaged']),
      refundMethod: z.enum(['CASH', 'ZAAD', 'CREDIT_NOTE']),
      reason: z.string().min(2),
      items: z.array(z.object({ productId: z.string().min(1), qtyMilli: z.number().int().positive() })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid return request.' });
      return;
    }
    try {
      const ret = processPosReturn(db, req.authUser!, parsed.data);
      res.status(201).json(ret);
    } catch (err) {
      res.status(400).json({ code: 'POS_RETURN_ERROR', message: (err as Error).message });
    }
  });

  // ---------------------------------------------------------------------------
  // Private ERP Routes (Permission-Checked)
  // ---------------------------------------------------------------------------
  app.get('/api/erp/dashboard', requireAuth, (req: AuthenticatedRequest, res) => {
    if (req.authUser!.role === 'customer') {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Staff access required.' });
      return;
    }
    const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : undefined;
    res.json(getDashboardAndReports(db, req.authUser!, branchId));
  });

  // Catalog & Products
  app.get('/api/erp/products', requirePermission('products.view'), (req: AuthenticatedRequest, res) => {
    const canSeeCost = req.authUser!.permissions.includes('products.cost.view');
    const products = db.prepare(`
      SELECT p.*, c.name as category_name
      FROM products p
      JOIN categories c ON c.id = p.category_id
      WHERE p.company_id = ?
      ORDER BY p.name ASC
    `).all(COMPANY_ID) as Array<Record<string, unknown>>;

    const altUnits = db.prepare(`SELECT * FROM product_units`).all() as Array<{ product_id: string }>;
    const priceHistory = db.prepare(`
      SELECT ph.*, u.full_name as changed_by_name
      FROM price_history ph LEFT JOIN users u ON u.id = ph.changed_by
      WHERE ph.company_id = ? ORDER BY ph.created_at DESC LIMIT 50
    `).all(COMPANY_ID);

    const sanitized = products.map((p) => {
      const copy: Record<string, unknown> = {
        ...p,
        alternateUnits: altUnits.filter((u) => u.product_id === p.id),
      };
      if (!canSeeCost) delete copy.cost_cents;
      return copy;
    });

    res.json({
      products: sanitized,
      categories: listPublicCategories(db),
      priceHistory,
    });
  });

  app.post('/api/erp/products', requirePermission('products.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      categoryId: z.string().min(1),
      sku: z.string().min(2).max(40),
      barcode: z.string().optional(),
      name: z.string().min(2).max(160),
      description: z.string().min(2).max(600),
      baseUnit: z.string().min(1).max(30),
      salePriceCents: z.number().int().nonnegative(),
      costCents: z.number().int().nonnegative(),
      reorderLevelMilli: z.number().int().nonnegative().optional(),
      isPublished: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid product fields.' });
      return;
    }
    const now = new Date().toISOString();
    const id = newId();
    try {
      db.exec('BEGIN IMMEDIATE;');
      db.prepare(`
        INSERT INTO products (
          id, company_id, category_id, sku, barcode, name, description, base_unit,
          sale_price_cents, cost_cents, reorder_level_milli, is_published, is_active, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        id,
        COMPANY_ID,
        parsed.data.categoryId,
        parsed.data.sku.trim().toUpperCase(),
        parsed.data.barcode?.trim() || null,
        parsed.data.name.trim(),
        parsed.data.description.trim(),
        parsed.data.baseUnit.trim(),
        parsed.data.salePriceCents,
        parsed.data.costCents,
        parsed.data.reorderLevelMilli ?? 20000,
        parsed.data.isPublished === false ? 0 : 1,
        now,
      );
      const locs = db.prepare(`SELECT id FROM stock_locations WHERE company_id = ?`).all(COMPANY_ID) as Array<{ id: string }>;
      for (const loc of locs) {
        db.prepare(`INSERT INTO stock_balances (id, company_id, product_id, location_id, quantity_on_hand_milli, quantity_reserved_milli, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?)`).run(newId(), COMPANY_ID, id, loc.id, now);
      }
      writeAuditLog(db, {
        actorId: req.authUser!.id,
        actorName: req.authUser!.fullName,
        action: 'PRODUCT_CREATED',
        recordType: 'product',
        recordId: id,
        afterObj: { sku: parsed.data.sku, name: parsed.data.name, salePriceCents: parsed.data.salePriceCents },
      });
      db.exec('COMMIT;');
      res.status(201).json({ id });
    } catch (err) {
      db.exec('ROLLBACK;');
      res.status(400).json({ code: 'PRODUCT_CREATE_ERROR', message: (err as Error).message });
    }
  });

  app.patch('/api/erp/products/:id', requirePermission('products.update'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      salePriceCents: z.number().int().nonnegative().optional(),
      isPublished: z.boolean().optional(),
      reason: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid update fields.' });
      return;
    }
    const prod = db.prepare(`SELECT * FROM products WHERE id = ? AND company_id = ?`).get(req.params.id, COMPANY_ID) as {
      id: string;
      sale_price_cents: number;
      is_published: number;
    } | undefined;
    if (!prod) {
      res.status(404).json({ code: 'NOT_FOUND', message: 'Product not found.' });
      return;
    }
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (parsed.data.salePriceCents !== undefined && parsed.data.salePriceCents !== prod.sale_price_cents) {
        db.prepare(`UPDATE products SET sale_price_cents = ? WHERE id = ?`).run(parsed.data.salePriceCents, prod.id);
        db.prepare(`
          INSERT INTO price_history (id, company_id, product_id, old_price_cents, new_price_cents, changed_by, reason, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(newId(), COMPANY_ID, prod.id, prod.sale_price_cents, parsed.data.salePriceCents, req.authUser!.id, parsed.data.reason || 'ERP price update', now);
      }
      if (parsed.data.isPublished !== undefined) {
        db.prepare(`UPDATE products SET is_published = ? WHERE id = ?`).run(parsed.data.isPublished ? 1 : 0, prod.id);
      }
      db.exec('COMMIT;');
      res.json({ ok: true });
    } catch (err) {
      db.exec('ROLLBACK;');
      res.status(400).json({ code: 'PRODUCT_UPDATE_ERROR', message: (err as Error).message });
    }
  });

  // Inventory & Movements & Adjustments
  app.get('/api/erp/inventory', requirePermission('inventory.view'), (_req, res) => {
    const locations = db.prepare(`SELECT * FROM stock_locations WHERE company_id = ? ORDER BY code ASC`).all(COMPANY_ID);
    const balances = db.prepare(`
      SELECT sb.*, p.sku, p.name as product_name, p.base_unit, p.reorder_level_milli,
             sl.name as location_name, sl.code as location_code, sl.location_type,
             (sb.quantity_on_hand_milli - sb.quantity_reserved_milli) as available_milli
      FROM stock_balances sb
      JOIN products p ON p.id = sb.product_id
      JOIN stock_locations sl ON sl.id = sb.location_id
      WHERE sb.company_id = ?
      ORDER BY p.name ASC, sl.code ASC
    `).all(COMPANY_ID);
    const movements = db.prepare(`
      SELECT sm.*, p.sku, p.name as product_name, sl.name as location_name, u.full_name as actor_name
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      JOIN stock_locations sl ON sl.id = sm.location_id
      LEFT JOIN users u ON u.id = sm.actor_id
      WHERE sm.company_id = ?
      ORDER BY sm.created_at DESC
      LIMIT 120
    `).all(COMPANY_ID);
    res.json({ locations, balances, movements });
  });

  app.post('/api/erp/stock-adjustments', requirePermission('inventory.adjust'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      productId: z.string().min(1),
      locationId: z.string().min(1),
      countedQtyMilli: z.number().int().nonnegative(),
      reason: z.string().min(3),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Product, location, counted qty, and reason are required.' });
      return;
    }
    try {
      const result = postStockAdjustment(db, req.authUser!, parsed.data);
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ code: 'ADJUSTMENT_ERROR', message: (err as Error).message });
    }
  });

  // Purchasing & Goods Receipts
  app.get('/api/erp/purchasing', requirePermission('purchasing.view'), (_req, res) => {
    const suppliers = db.prepare(`SELECT * FROM suppliers WHERE company_id = ? ORDER BY name ASC`).all(COMPANY_ID);
    const pos = db.prepare(`
      SELECT po.*, s.name as supplier_name
      FROM purchase_orders po
      JOIN suppliers s ON s.id = po.supplier_id
      WHERE po.company_id = ?
      ORDER BY po.created_at DESC
    `).all(COMPANY_ID) as Array<Record<string, unknown>>;
    const poWithItems = pos.map((po) => ({
      ...po,
      items: db.prepare(`
        SELECT poi.*, p.sku, p.name as product_name, p.base_unit
        FROM purchase_order_items poi
        JOIN products p ON p.id = poi.product_id
        WHERE poi.po_id = ?
      `).all(po.id as string),
    }));
    const receipts = db.prepare(`
      SELECT gr.*, po.po_number, sl.name as location_name, u.full_name as received_by_name
      FROM goods_receipts gr
      JOIN purchase_orders po ON po.id = gr.po_id
      JOIN stock_locations sl ON sl.id = gr.location_id
      JOIN users u ON u.id = gr.received_by
      WHERE gr.company_id = ?
      ORDER BY gr.created_at DESC
    `).all(COMPANY_ID);
    res.json({ suppliers, purchaseOrders: poWithItems, receipts });
  });

  app.post('/api/erp/purchase-orders', requirePermission('purchasing.manage'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      supplierId: z.string().min(1),
      expectedDate: z.string().min(4),
      notes: z.string().optional(),
      approveImmediately: z.boolean().optional(),
      items: z.array(z.object({
        productId: z.string().min(1),
        orderedQtyMilli: z.number().int().positive(),
        unitCostCents: z.number().int().nonnegative(),
      })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid purchase order payload.' });
      return;
    }
    const poId = newId();
    const poNumber = nextSequenceNumber(db, 'purchase_orders', 'po_number', 'PO-2026');
    const now = new Date().toISOString();
    let totalCents = 0;
    for (const i of parsed.data.items) {
      totalCents += Math.round((i.orderedQtyMilli * i.unitCostCents) / 1000);
    }
    const status = parsed.data.approveImmediately ? 'approved' : 'draft';

    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare(`
        INSERT INTO purchase_orders (id, company_id, po_number, supplier_id, status, expected_date, total_cents, notes, created_by, approved_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(poId, COMPANY_ID, poNumber, parsed.data.supplierId, status, parsed.data.expectedDate, totalCents, parsed.data.notes || '', req.authUser!.id, status === 'approved' ? req.authUser!.id : null, now);
      for (const i of parsed.data.items) {
        db.prepare(`INSERT INTO purchase_order_items (id, po_id, product_id, ordered_qty_milli, received_qty_milli, unit_cost_cents) VALUES (?, ?, ?, ?, 0, ?)`).run(
          newId(), poId, i.productId, i.orderedQtyMilli, i.unitCostCents,
        );
      }
      db.exec('COMMIT;');
      res.status(201).json({ poId, poNumber, status });
    } catch (err) {
      db.exec('ROLLBACK;');
      res.status(400).json({ code: 'PO_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/erp/goods-receipts', requirePermission('inventory.receive'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      poId: z.string().min(1),
      locationId: z.string().min(1),
      notes: z.string().optional(),
      items: z.array(z.object({ poItemId: z.string().min(1), receivedQtyMilli: z.number().int().positive() })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid goods receipt payload.' });
      return;
    }
    try {
      const grn = receiveGoodsReceipt(db, req.authUser!, parsed.data);
      res.status(201).json(grn);
    } catch (err) {
      res.status(400).json({ code: 'GRN_ERROR', message: (err as Error).message });
    }
  });

  // Transfers
  app.get('/api/erp/transfers', requirePermission('inventory.view'), (_req, res) => {
    const transfers = db.prepare(`
      SELECT t.*, sl_src.name as source_name, sl_dst.name as destination_name
      FROM stock_transfers t
      JOIN stock_locations sl_src ON sl_src.id = t.source_location_id
      JOIN stock_locations sl_dst ON sl_dst.id = t.destination_location_id
      WHERE t.company_id = ?
      ORDER BY t.created_at DESC
    `).all(COMPANY_ID) as Array<Record<string, unknown>>;

    const withItems = transfers.map((t) => ({
      ...t,
      items: db.prepare(`
        SELECT ti.*, p.sku, p.name as product_name, p.base_unit
        FROM stock_transfer_items ti
        JOIN products p ON p.id = ti.product_id
        WHERE ti.transfer_id = ?
      `).all(t.id as string),
    }));
    res.json({ transfers: withItems });
  });

  app.post('/api/erp/transfers', requirePermission('inventory.transfer'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      sourceLocationId: z.string().min(1),
      destinationLocationId: z.string().min(1),
      notes: z.string().optional(),
      items: z.array(z.object({ productId: z.string().min(1), qtyMilli: z.number().int().positive() })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid transfer payload.' });
      return;
    }
    try {
      const trf = createTransfer(db, req.authUser!, parsed.data);
      res.status(201).json(trf);
    } catch (err) {
      res.status(400).json({ code: 'TRANSFER_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/erp/transfers/:id/:action', requirePermission('inventory.transfer'), (req: AuthenticatedRequest, res) => {
    const action = req.params.action;
    if (action !== 'dispatch' && action !== 'receive' && action !== 'cancel') {
      res.status(400).json({ code: 'INVALID_ACTION', message: 'Invalid transfer action.' });
      return;
    }
    const map = { dispatch: 'dispatched', receive: 'received', cancel: 'cancelled' } as const;
    try {
      const result = transitionTransfer(db, req.authUser!, req.params.id, map[action]);
      res.json(result);
    } catch (err) {
      res.status(400).json({ code: 'TRANSFER_TRANSITION_ERROR', message: (err as Error).message });
    }
  });

  // Online Orders ERP Queue
  app.get('/api/erp/orders', requirePermission('orders.online.view'), (_req, res) => {
    res.json({ orders: listErpOnlineOrders(db) });
  });

  app.post('/api/erp/orders/:id/status', requirePermission('orders.online.fulfill'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      status: z.enum(['paid', 'processing', 'ready', 'fulfilled', 'cancelled']),
      reason: z.string().optional(),
      fulfillmentLocationId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid order status payload.' });
      return;
    }
    if (parsed.data.status === 'cancelled' && !req.authUser!.permissions.includes('orders.online.cancel')) {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Missing permission to cancel online orders.' });
      return;
    }
    try {
      const result = advanceOnlineOrderStatus(
        db,
        req.params.id,
        parsed.data.status,
        req.authUser!,
        parsed.data.reason,
        parsed.data.fulfillmentLocationId,
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ code: 'ORDER_TRANSITION_ERROR', message: (err as Error).message });
    }
  });

  // Sales & Cash Sessions History
  app.get('/api/erp/sales', requirePermission('sales.view'), (req: AuthenticatedRequest, res) => {
    const actor = req.authUser!;
    const branchClause =
      actor.role === 'branch_manager' || actor.role === 'cashier' ? 'AND s.branch_id = ?' : '';
    const args =
      actor.role === 'branch_manager' || actor.role === 'cashier'
        ? [COMPANY_ID, actor.branchIds[0]]
        : [COMPANY_ID];

    const sales = db.prepare(`
      SELECT s.*, b.name as branch_name, u.full_name as cashier_name, c.name as customer_name
      FROM sales s
      LEFT JOIN branches b ON b.id = s.branch_id
      LEFT JOIN users u ON u.id = s.cashier_id
      LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.company_id = ? ${branchClause}
      ORDER BY s.created_at DESC
      LIMIT 100
    `).all(...args) as Array<Record<string, unknown>>;

    const salesWithItems = sales.map((s) => ({
      ...s,
      items: db.prepare(`SELECT * FROM sale_items WHERE sale_id = ?`).all(s.id as string),
      payments: db.prepare(`SELECT * FROM sale_payments WHERE sale_id = ?`).all(s.id as string),
    }));

    const sessions = db.prepare(`
      SELECT ps.*, t.code as terminal_code, b.name as branch_name, u.full_name as cashier_name
      FROM pos_sessions ps
      JOIN pos_terminals t ON t.id = ps.terminal_id
      JOIN branches b ON b.id = ps.branch_id
      JOIN users u ON u.id = ps.cashier_id
      WHERE ps.company_id = ?
      ORDER BY ps.opened_at DESC
      LIMIT 50
    `).all(COMPANY_ID);

    const returns = db.prepare(`
      SELECT r.*, s.sale_number, u.full_name as actor_name
      FROM returns r
      LEFT JOIN sales s ON s.id = r.sale_id
      JOIN users u ON u.id = r.actor_id
      WHERE r.company_id = ?
      ORDER BY r.created_at DESC
    `).all(COMPANY_ID);

    res.json({ sales: salesWithItems, sessions, returns });
  });

  app.get('/api/erp/sales/:id/receipt', requirePermission('sales.view'), (req, res) => {
    try {
      res.json({ receipt: getSaleReceipt(db, req.params.id) });
    } catch (err) {
      res.status(404).json({ code: 'NOT_FOUND', message: (err as Error).message });
    }
  });

  // Customers & Credit Ledger
  app.get('/api/erp/customers', requirePermission('customers.view'), (_req, res) => {
    const customers = db.prepare(`SELECT * FROM customers WHERE company_id = ? ORDER BY name ASC`).all(COMPANY_ID) as Array<Record<string, unknown>>;
    const enriched = customers.map((c) => {
      const outstandingCents = getCustomerOutstandingCents(db, c.id as string);
      const ledger = db.prepare(`
        SELECT * FROM customer_ledger_entries WHERE customer_id = ? ORDER BY created_at DESC
      `).all(c.id as string);
      const openInvoices = db.prepare(`
        SELECT id, sale_number, total_cents, credit_cents, created_at
        FROM sales WHERE customer_id = ? AND credit_cents > 0 ORDER BY created_at DESC
      `).all(c.id as string);
      return {
        ...c,
        outstandingCents,
        creditAvailableCents: Math.max(0, (c.credit_limit_cents as number) - outstandingCents),
        ledger,
        openInvoices,
      };
    });
    res.json({ customers: enriched });
  });

  app.post('/api/erp/customers', requirePermission('customers.manage'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      name: z.string().min(2),
      phone: z.string().min(6),
      email: z.string().email().optional().or(z.literal('')),
      address: z.string().optional(),
      creditLimitCents: z.number().int().nonnegative(),
      paymentTermsDays: z.number().int().nonnegative(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid customer data.' });
      return;
    }
    const id = newId();
    db.prepare(`
      INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, COMPANY_ID, parsed.data.name, parsed.data.phone, parsed.data.email || null, parsed.data.address || '', parsed.data.creditLimitCents, parsed.data.paymentTermsDays, new Date().toISOString());
    res.status(201).json({ id });
  });

  app.post('/api/erp/customers/:id/payments', requirePermission('customers.credit.collect'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      method: z.enum(['CASH', 'ZAAD']),
      amountCents: z.number().int().positive(),
      reference: z.string().optional(),
      allocateToSaleId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid customer payment.' });
      return;
    }
    try {
      const result = recordCustomerPayment(db, req.authUser!, {
        customerId: req.params.id,
        ...parsed.data,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ code: 'PAYMENT_ERROR', message: (err as Error).message });
    }
  });

  // Payments, Refunds & Reconciliation
  app.get('/api/erp/payments', requirePermission('finance.payments.view'), (_req, res) => {
    const payments = db.prepare(`
      SELECT p.*, o.order_number, s.sale_number, c.name as customer_name
      FROM payments p
      LEFT JOIN online_orders o ON o.id = p.online_order_id
      LEFT JOIN sales s ON s.id = p.sale_id
      LEFT JOIN customers c ON c.id = p.customer_id
      WHERE p.company_id = ?
      ORDER BY p.created_at DESC
    `).all(COMPANY_ID);
    const refunds = db.prepare(`
      SELECT r.*, u.full_name as actor_name
      FROM refunds r LEFT JOIN users u ON u.id = r.actor_id
      WHERE r.company_id = ?
      ORDER BY r.created_at DESC
    `).all(COMPANY_ID);
    res.json({ payments, refunds });
  });

  app.post('/api/erp/payments/:id/reconcile', requirePermission('finance.reconcile'), (req: AuthenticatedRequest, res) => {
    db.prepare(`UPDATE payments SET provider_settled = 1 WHERE id = ? AND company_id = ?`).run(req.params.id, COMPANY_ID);
    writeAuditLog(db, {
      actorId: req.authUser!.id,
      actorName: req.authUser!.fullName,
      action: 'PAYMENT_RECONCILED',
      recordType: 'payment',
      recordId: req.params.id,
    });
    res.json({ ok: true });
  });

  // Expenses
  app.get('/api/erp/expenses', requirePermission('finance.expenses.create'), (_req, res) => {
    const categories = db.prepare(`SELECT * FROM expense_categories WHERE company_id = ?`).all(COMPANY_ID);
    const expenses = db.prepare(`
      SELECT e.*, ec.name as category_name, b.name as branch_name, u.full_name as created_by_name
      FROM expenses e
      JOIN expense_categories ec ON ec.id = e.category_id
      LEFT JOIN branches b ON b.id = e.branch_id
      JOIN users u ON u.id = e.created_by
      WHERE e.company_id = ?
      ORDER BY e.created_at DESC
    `).all(COMPANY_ID);
    res.json({ categories, expenses });
  });

  app.post('/api/erp/expenses', requirePermission('finance.expenses.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      categoryId: z.string().min(1),
      branchId: z.string().nullable().optional(),
      vendorName: z.string().min(2),
      paymentMethod: z.enum(['CASH', 'ZAAD']),
      amountCents: z.number().int().positive(),
      expenseDate: z.string().min(4),
      notes: z.string().optional(),
      submitImmediately: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid expense payload.' });
      return;
    }
    const id = newId();
    const num = nextSequenceNumber(db, 'expenses', 'expense_number', 'EXP-2026');
    const status = parsed.data.submitImmediately ? 'submitted' : 'draft';
    db.prepare(`
      INSERT INTO expenses (id, company_id, expense_number, category_id, branch_id, vendor_name, payment_method, amount_cents, expense_date, notes, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, COMPANY_ID, num, parsed.data.categoryId, parsed.data.branchId || null, parsed.data.vendorName, parsed.data.paymentMethod, parsed.data.amountCents, parsed.data.expenseDate, parsed.data.notes || '', status, req.authUser!.id, new Date().toISOString());
    res.status(201).json({ id, expenseNumber: num, status });
  });

  app.post('/api/erp/expenses/:id/transition', requirePermission('finance.expenses.create'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({ status: z.enum(['submitted', 'approved', 'rejected', 'posted', 'draft']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid target status.' });
      return;
    }
    try {
      const result = transitionExpense(db, req.authUser!, req.params.id, parsed.data.status);
      res.json(result);
    } catch (err) {
      res.status(400).json({ code: 'EXPENSE_ERROR', message: (err as Error).message });
    }
  });

  // Accounting & Double-Entry Journals
  app.get('/api/erp/accounting', requirePermission('accounting.reports.view'), (_req, res) => {
    const accounts = db.prepare(`SELECT * FROM accounts WHERE company_id = ? ORDER BY code ASC`).all(COMPANY_ID);
    const journals = db.prepare(`
      SELECT je.*, u.full_name as posted_by_name
      FROM journal_entries je
      LEFT JOIN users u ON u.id = je.posted_by
      WHERE je.company_id = ?
      ORDER BY je.posted_at DESC
      LIMIT 100
    `).all(COMPANY_ID) as Array<Record<string, unknown>>;

    const withLines = journals.map((j) => ({
      ...j,
      lines: db.prepare(`
        SELECT jl.*, a.code as account_code, a.name as account_name
        FROM journal_lines jl
        JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_entry_id = ?
      `).all(j.id as string),
    }));

    const trialBalance = db.prepare(`
      SELECT a.id, a.code, a.name, a.account_type, a.normal_side,
             COALESCE(SUM(jl.debit_cents), 0) as total_debit_cents,
             COALESCE(SUM(jl.credit_cents), 0) as total_credit_cents
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_id = a.id
      WHERE a.company_id = ?
      GROUP BY a.id, a.code, a.name, a.account_type, a.normal_side
      ORDER BY a.code ASC
    `).all(COMPANY_ID);

    res.json({ accounts, journals: withLines, trialBalance });
  });

  app.post('/api/erp/accounting/journals', requirePermission('accounting.journals.post'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      description: z.string().min(3),
      lines: z.array(z.object({
        accountId: z.string().min(1),
        debitCents: z.number().int().nonnegative(),
        creditCents: z.number().int().nonnegative(),
        memo: z.string().optional(),
      })).min(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid journal lines.' });
      return;
    }
    db.exec('BEGIN IMMEDIATE;');
    try {
      const id = postBalancedJournal(db, {
        sourceType: 'MANUAL_JOURNAL',
        sourceId: 'MANUAL',
        description: parsed.data.description,
        postedBy: req.authUser!.id,
        lines: parsed.data.lines,
      });
      writeAuditLog(db, {
        actorId: req.authUser!.id,
        actorName: req.authUser!.fullName,
        action: 'MANUAL_JOURNAL_POSTED',
        recordType: 'journal_entry',
        recordId: id,
        afterObj: { description: parsed.data.description },
      });
      db.exec('COMMIT;');
      res.status(201).json({ id });
    } catch (err) {
      db.exec('ROLLBACK;');
      res.status(400).json({ code: 'JOURNAL_ERROR', message: (err as Error).message });
    }
  });

  app.post('/api/erp/accounting/journals/:id/reverse', requirePermission('accounting.journals.post'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({ reason: z.string().min(3) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Reversal reason required.' });
      return;
    }
    try {
      const reversalId = reverseJournalEntry(db, req.params.id, req.authUser!.id, req.authUser!.fullName, parsed.data.reason);
      res.status(201).json({ reversalId });
    } catch (err) {
      res.status(400).json({ code: 'REVERSAL_ERROR', message: (err as Error).message });
    }
  });

  // Users, Branches, Terminals, Settings & Audit Log
  app.get('/api/erp/admin', requirePermission('users.manage'), (_req, res) => {
    const company = db.prepare(`SELECT * FROM companies WHERE id = ?`).get(COMPANY_ID);
    const branches = db.prepare(`SELECT * FROM branches WHERE company_id = ?`).all(COMPANY_ID);
    const locations = db.prepare(`SELECT * FROM stock_locations WHERE company_id = ?`).all(COMPANY_ID);
    const terminals = db.prepare(`SELECT * FROM pos_terminals WHERE company_id = ?`).all(COMPANY_ID);
    const roles = db.prepare(`SELECT * FROM roles`).all();
    const users = db.prepare(`
      SELECT u.id, u.email, u.full_name, u.phone, u.mfa_enabled, u.is_active, u.created_at,
             r.key as role_key, r.name as role_name
      FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.company_id = ?
      ORDER BY u.created_at ASC
    `).all(COMPANY_ID);
    const outbox = db.prepare(`SELECT * FROM outbox_events WHERE company_id = ? ORDER BY created_at DESC LIMIT 30`).all(COMPANY_ID);
    res.json({ company, branches, locations, terminals, roles, users, outbox, zaadConfig: { mode: getZaadConfig().mode, merchantId: getZaadConfig().merchantId } });
  });

  app.patch('/api/erp/settings', requirePermission('settings.manage'), (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      allowNegativeStock: z.boolean().optional(),
      expenseApprovalThresholdCents: z.number().int().nonnegative().optional(),
      deliveryFeeCents: z.number().int().nonnegative().optional(),
      freeDeliveryThresholdCents: z.number().int().nonnegative().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid settings payload.' });
      return;
    }
    const before = db.prepare(`SELECT * FROM companies WHERE id = ?`).get(COMPANY_ID);
    if (parsed.data.allowNegativeStock !== undefined) {
      db.prepare(`UPDATE companies SET allow_negative_stock = ? WHERE id = ?`).run(parsed.data.allowNegativeStock ? 1 : 0, COMPANY_ID);
    }
    if (parsed.data.expenseApprovalThresholdCents !== undefined) {
      db.prepare(`UPDATE companies SET expense_approval_threshold_cents = ? WHERE id = ?`).run(parsed.data.expenseApprovalThresholdCents, COMPANY_ID);
    }
    if (parsed.data.deliveryFeeCents !== undefined) {
      db.prepare(`UPDATE companies SET delivery_fee_cents = ? WHERE id = ?`).run(parsed.data.deliveryFeeCents, COMPANY_ID);
    }
    if (parsed.data.freeDeliveryThresholdCents !== undefined) {
      db.prepare(`UPDATE companies SET free_delivery_threshold_cents = ? WHERE id = ?`).run(parsed.data.freeDeliveryThresholdCents, COMPANY_ID);
    }
    const after = db.prepare(`SELECT * FROM companies WHERE id = ?`).get(COMPANY_ID);
    writeAuditLog(db, {
      actorId: req.authUser!.id,
      actorName: req.authUser!.fullName,
      action: 'SETTINGS_UPDATED',
      recordType: 'company',
      recordId: COMPANY_ID,
      beforeObj: before,
      afterObj: after,
    });
    res.json({ company: after });
  });

  app.get('/api/erp/audit', requirePermission('audit.view'), (_req, res) => {
    const logs = db.prepare(`
      SELECT * FROM audit_logs WHERE company_id = ? ORDER BY created_at DESC LIMIT 150
    `).all(COMPANY_ID);
    res.json({ logs });
  });

  return app;
}
