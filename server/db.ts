import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !/^[0-9a-f]{128}$/i.test(keyHex)) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

export function newId(): string {
  return crypto.randomUUID();
}

export interface InitDatabaseOptions {
  enableDemoSeed?: boolean;
}

export function isProductionEnvironment(): boolean {
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

export function isDemoSeedRequested(options?: InitDatabaseOptions): boolean {
  if (options?.enableDemoSeed !== undefined) {
    return options.enableDemoSeed;
  }
  return (process.env.ENABLE_DEMO_SEED || '').trim().toLowerCase() === 'true';
}

export function initDatabase(dbPath?: string, options?: InitDatabaseOptions): DatabaseSync {
  const resolvedPath =
    dbPath ??
    process.env.DATABASE_PATH ??
    path.resolve(process.cwd(), 'data', 'dhismomart.db');

  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (resolvedPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      timezone TEXT NOT NULL DEFAULT 'Africa/Mogadishu',
      allow_negative_stock INTEGER NOT NULL DEFAULT 0 CHECK (allow_negative_stock IN (0, 1)),
      valuation_method TEXT NOT NULL DEFAULT 'WEIGHTED_AVERAGE' CHECK (valuation_method IN ('WEIGHTED_AVERAGE', 'FIFO')),
      expense_approval_threshold_cents INTEGER NOT NULL DEFAULT 50000,
      delivery_fee_cents INTEGER NOT NULL DEFAULT 1500,
      free_delivery_threshold_cents INTEGER NOT NULL DEFAULT 25000,
      receipt_footer TEXT NOT NULL DEFAULT 'Mahadsanid! MBM Maasha Allah Building Materials — Build Better, Build Stronger.'
    );

    CREATE TABLE IF NOT EXISTS branches (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      phone TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE (company_id, code)
    );

    CREATE TABLE IF NOT EXISTS stock_locations (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      branch_id TEXT REFERENCES branches(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      location_type TEXT NOT NULL CHECK (location_type IN ('central_warehouse', 'branch_stock', 'online_fulfillment', 'transit', 'damaged')),
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE (company_id, code)
    );

    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS permissions (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id TEXT NOT NULL REFERENCES roles(id),
      permission_id TEXT NOT NULL REFERENCES permissions(id),
      PRIMARY KEY (role_id, permission_id)
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      address TEXT NOT NULL DEFAULT '',
      credit_limit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_cents >= 0),
      payment_terms_days INTEGER NOT NULL DEFAULT 30,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      phone TEXT,
      password_hash TEXT NOT NULL,
      role_id TEXT NOT NULL REFERENCES roles(id),
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      mfa_pin_hash TEXT,
      customer_id TEXT REFERENCES customers(id),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_branch_assignments (
      user_id TEXT NOT NULL REFERENCES users(id),
      branch_id TEXT NOT NULL REFERENCES branches(id),
      PRIMARY KEY (user_id, branch_id)
    );

    CREATE TABLE IF NOT EXISTS pos_terminals (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      branch_id TEXT NOT NULL REFERENCES branches(id),
      stock_location_id TEXT NOT NULL REFERENCES stock_locations(id),
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE (company_id, code)
    );

    CREATE TABLE IF NOT EXISTS user_terminal_assignments (
      user_id TEXT NOT NULL REFERENCES users(id),
      terminal_id TEXT NOT NULL REFERENCES pos_terminals(id),
      PRIMARY KEY (user_id, terminal_id)
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      mfa_verified INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE (company_id, slug)
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      category_id TEXT NOT NULL REFERENCES categories(id),
      sku TEXT NOT NULL,
      barcode TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      base_unit TEXT NOT NULL,
      sale_price_cents INTEGER NOT NULL CHECK (sale_price_cents >= 0),
      cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0),
      reorder_level_milli INTEGER NOT NULL DEFAULT 10000,
      image_url TEXT,
      is_published INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      UNIQUE (company_id, sku)
    );

    CREATE TABLE IF NOT EXISTS product_units (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL REFERENCES products(id),
      unit_name TEXT NOT NULL,
      conversion_factor_milli INTEGER NOT NULL CHECK (conversion_factor_milli > 0),
      sale_price_cents INTEGER NOT NULL CHECK (sale_price_cents >= 0),
      UNIQUE (product_id, unit_name)
    );

    CREATE TABLE IF NOT EXISTS price_history (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      old_price_cents INTEGER NOT NULL,
      new_price_cents INTEGER NOT NULL,
      changed_by TEXT REFERENCES users(id),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_balances (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      quantity_on_hand_milli INTEGER NOT NULL DEFAULT 0,
      quantity_reserved_milli INTEGER NOT NULL DEFAULT 0 CHECK (quantity_reserved_milli >= 0),
      updated_at TEXT NOT NULL,
      UNIQUE (company_id, product_id, location_id)
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      movement_type TEXT NOT NULL CHECK (movement_type IN (
        'PURCHASE_RECEIPT', 'POS_SALE', 'ONLINE_RESERVE', 'ONLINE_RELEASE',
        'ONLINE_FULFILL', 'CUSTOMER_RETURN', 'ADJUSTMENT', 'TRANSFER_OUT', 'TRANSFER_IN'
      )),
      qty_delta_milli INTEGER NOT NULL,
      reserved_delta_milli INTEGER NOT NULL DEFAULT 0,
      unit_cost_cents INTEGER NOT NULL DEFAULT 0,
      reference_type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      actor_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      system_qty_milli INTEGER NOT NULL,
      counted_qty_milli INTEGER NOT NULL,
      qty_delta_milli INTEGER NOT NULL,
      reason TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      address TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS purchase_orders (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      po_number TEXT NOT NULL UNIQUE,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'partially_received', 'received', 'cancelled')),
      expected_date TEXT NOT NULL,
      total_cents INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id),
      approved_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS purchase_order_items (
      id TEXT PRIMARY KEY,
      po_id TEXT NOT NULL REFERENCES purchase_orders(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      ordered_qty_milli INTEGER NOT NULL CHECK (ordered_qty_milli > 0),
      received_qty_milli INTEGER NOT NULL DEFAULT 0 CHECK (received_qty_milli >= 0),
      unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0)
    );

    CREATE TABLE IF NOT EXISTS goods_receipts (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      receipt_number TEXT NOT NULL UNIQUE,
      po_id TEXT NOT NULL REFERENCES purchase_orders(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      total_cents INTEGER NOT NULL,
      received_by TEXT NOT NULL REFERENCES users(id),
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS goods_receipt_items (
      id TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL REFERENCES goods_receipts(id),
      po_item_id TEXT NOT NULL REFERENCES purchase_order_items(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      received_qty_milli INTEGER NOT NULL CHECK (received_qty_milli > 0),
      unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0)
    );

    CREATE TABLE IF NOT EXISTS stock_transfers (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      transfer_number TEXT NOT NULL UNIQUE,
      source_location_id TEXT NOT NULL REFERENCES stock_locations(id),
      destination_location_id TEXT NOT NULL REFERENCES stock_locations(id),
      transit_location_id TEXT NOT NULL REFERENCES stock_locations(id),
      status TEXT NOT NULL CHECK (status IN ('draft', 'dispatched', 'received', 'cancelled')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id),
      dispatched_by TEXT REFERENCES users(id),
      received_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      dispatched_at TEXT,
      received_at TEXT
    );

    CREATE TABLE IF NOT EXISTS stock_transfer_items (
      id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL REFERENCES stock_transfers(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      qty_milli INTEGER NOT NULL CHECK (qty_milli > 0)
    );

    CREATE TABLE IF NOT EXISTS pos_sessions (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      terminal_id TEXT NOT NULL REFERENCES pos_terminals(id),
      branch_id TEXT NOT NULL REFERENCES branches(id),
      stock_location_id TEXT NOT NULL REFERENCES stock_locations(id),
      cashier_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
      opening_cash_cents INTEGER NOT NULL CHECK (opening_cash_cents >= 0),
      cash_in_cents INTEGER NOT NULL DEFAULT 0,
      cash_out_cents INTEGER NOT NULL DEFAULT 0,
      expected_cash_cents INTEGER NOT NULL DEFAULT 0,
      counted_cash_cents INTEGER,
      variance_cents INTEGER,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      close_notes TEXT
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      sale_number TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL CHECK (channel IN ('POS', 'ONLINE')),
      branch_id TEXT REFERENCES branches(id),
      stock_location_id TEXT REFERENCES stock_locations(id),
      pos_session_id TEXT REFERENCES pos_sessions(id),
      terminal_id TEXT REFERENCES pos_terminals(id),
      cashier_id TEXT REFERENCES users(id),
      customer_id TEXT REFERENCES customers(id),
      subtotal_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      paid_cents INTEGER NOT NULL,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('posted', 'partially_returned', 'returned')),
      created_at TEXT NOT NULL,
      CHECK (
        (channel = 'POS' AND branch_id IS NOT NULL AND stock_location_id IS NOT NULL AND pos_session_id IS NOT NULL)
        OR
        (channel = 'ONLINE' AND branch_id IS NULL AND pos_session_id IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      sku TEXT NOT NULL,
      product_name TEXT NOT NULL,
      unit_name TEXT NOT NULL,
      qty_milli INTEGER NOT NULL,
      conversion_factor_milli INTEGER NOT NULL,
      base_qty_milli INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      unit_cost_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      line_total_cents INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS online_orders (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      order_number TEXT NOT NULL UNIQUE,
      customer_id TEXT REFERENCES customers(id),
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      delivery_address TEXT NOT NULL,
      notes TEXT,
      branch_id TEXT CHECK (branch_id IS NULL),
      pos_session_id TEXT CHECK (pos_session_id IS NULL),
      fulfillment_location_id TEXT REFERENCES stock_locations(id),
      status TEXT NOT NULL CHECK (status IN (
        'pending_payment', 'paid', 'needs_review', 'processing', 'ready', 'fulfilled', 'cancelled', 'returned'
      )),
      subtotal_cents INTEGER NOT NULL,
      delivery_fee_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      payment_ref TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS online_order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES online_orders(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      sku TEXT NOT NULL,
      product_name TEXT NOT NULL,
      unit_name TEXT NOT NULL,
      qty_milli INTEGER NOT NULL,
      conversion_factor_milli INTEGER NOT NULL,
      base_qty_milli INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      unit_cost_cents INTEGER NOT NULL,
      line_total_cents INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_status_history (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES online_orders(id),
      previous_status TEXT,
      new_status TEXT NOT NULL,
      actor_id TEXT,
      actor_name TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_reservations (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      order_id TEXT NOT NULL REFERENCES online_orders(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      qty_base_milli INTEGER NOT NULL CHECK (qty_base_milli > 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'consumed', 'released')),
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE (order_id, product_id, location_id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      payment_ref TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL CHECK (channel IN ('POS', 'ONLINE', 'RECEIVABLE')),
      method TEXT NOT NULL CHECK (method IN ('CASH', 'ZAAD', 'CREDIT')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled', 'reversed')),
      provider_tx_id TEXT UNIQUE,
      sale_id TEXT REFERENCES sales(id),
      online_order_id TEXT REFERENCES online_orders(id),
      customer_id TEXT REFERENCES customers(id),
      provider_settled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      verified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sale_payments (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id),
      payment_id TEXT REFERENCES payments(id),
      method TEXT NOT NULL CHECK (method IN ('CASH', 'ZAAD', 'CREDIT')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      reference TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS returns (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      return_number TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL CHECK (channel IN ('POS', 'ONLINE')),
      sale_id TEXT REFERENCES sales(id),
      online_order_id TEXT REFERENCES online_orders(id),
      branch_id TEXT REFERENCES branches(id),
      location_id TEXT NOT NULL REFERENCES stock_locations(id),
      disposition TEXT NOT NULL CHECK (disposition IN ('restock', 'damaged')),
      reason TEXT NOT NULL,
      total_refund_cents INTEGER NOT NULL,
      refund_method TEXT NOT NULL CHECK (refund_method IN ('CASH', 'ZAAD', 'CREDIT_NOTE')),
      actor_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS return_items (
      id TEXT PRIMARY KEY,
      return_id TEXT NOT NULL REFERENCES returns(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      qty_milli INTEGER NOT NULL,
      base_qty_milli INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      unit_cost_cents INTEGER NOT NULL,
      line_total_cents INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refunds (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      refund_number TEXT NOT NULL UNIQUE,
      payment_id TEXT REFERENCES payments(id),
      return_id TEXT REFERENCES returns(id),
      online_order_id TEXT REFERENCES online_orders(id),
      method TEXT NOT NULL CHECK (method IN ('CASH', 'ZAAD', 'CREDIT_NOTE')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('completed', 'pending')),
      actor_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_ledger_entries (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      customer_id TEXT NOT NULL REFERENCES customers(id),
      entry_type TEXT NOT NULL CHECK (entry_type IN ('INVOICE', 'PAYMENT', 'CREDIT_NOTE')),
      reference_type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      invoice_number TEXT,
      debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
      credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
      due_date TEXT,
      notes TEXT,
      actor_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_allocations (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      customer_id TEXT NOT NULL REFERENCES customers(id),
      ledger_payment_id TEXT NOT NULL REFERENCES customer_ledger_entries(id),
      invoice_sale_id TEXT NOT NULL REFERENCES sales(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      actor_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS expense_categories (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      UNIQUE (company_id, name)
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      expense_number TEXT NOT NULL UNIQUE,
      category_id TEXT NOT NULL REFERENCES expense_categories(id),
      branch_id TEXT REFERENCES branches(id),
      vendor_name TEXT NOT NULL,
      payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH', 'ZAAD')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      expense_date TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'posted')),
      created_by TEXT NOT NULL REFERENCES users(id),
      approved_by TEXT REFERENCES users(id),
      posted_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      account_type TEXT NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'COGS', 'EXPENSE')),
      normal_side TEXT NOT NULL CHECK (normal_side IN ('DEBIT', 'CREDIT')),
      UNIQUE (company_id, code)
    );

    CREATE TABLE IF NOT EXISTS journal_entries (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      entry_number TEXT NOT NULL UNIQUE,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'posted' CHECK (status = 'posted'),
      is_reversal INTEGER NOT NULL DEFAULT 0,
      reversed_entry_id TEXT REFERENCES journal_entries(id),
      posted_by TEXT REFERENCES users(id),
      posted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS journal_lines (
      id TEXT PRIMARY KEY,
      journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      debit_cents INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
      credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
      memo TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      actor_id TEXT,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      record_type TEXT NOT NULL,
      record_id TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (scope, key)
    );

    CREATE TABLE IF NOT EXISTS outbox_events (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id),
      event_type TEXT NOT NULL,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      processed_at TEXT
    );

    -- Immutability triggers (Spec §7, §8, §10, Appendix A)
    CREATE TRIGGER IF NOT EXISTS prevent_stock_movements_update
      BEFORE UPDATE ON stock_movements
      BEGIN
        SELECT RAISE(ABORT, 'stock_movements is an immutable ledger');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_stock_movements_delete
      BEFORE DELETE ON stock_movements
      BEGIN
        SELECT RAISE(ABORT, 'stock_movements is an immutable ledger');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_journal_entries_update
      BEFORE UPDATE ON journal_entries
      BEGIN
        SELECT RAISE(ABORT, 'Posted journal_entries are immutable');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_journal_entries_delete
      BEFORE DELETE ON journal_entries
      BEGIN
        SELECT RAISE(ABORT, 'Posted journal_entries cannot be deleted');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_journal_lines_update
      BEFORE UPDATE ON journal_lines
      BEGIN
        SELECT RAISE(ABORT, 'Posted journal_lines are immutable');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_journal_lines_delete
      BEFORE DELETE ON journal_lines
      BEGIN
        SELECT RAISE(ABORT, 'Posted journal_lines cannot be deleted');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_update
      BEFORE UPDATE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs are immutable');
      END;

    CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_delete
      BEFORE DELETE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs cannot be deleted');
      END;
  `);

  const ownerCount = (db.prepare(`SELECT COUNT(*) as c FROM users WHERE role_id = 'role-owner'`).get() as { c: number }).c;
  if (ownerCount <= 1) {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_owner ON users(role_id) WHERE role_id = 'role-owner';`);
  }

  ensureBaselineSystemData(db);

  if (isDemoSeedRequested(options)) {
    if (isProductionEnvironment()) {
      console.warn('[SECURITY] Demo data seeding is strictly disabled in production (ENABLE_DEMO_SEED ignored).');
    } else {
      seedDemoData(db);
    }
  }

  return db;
}

export const COMPANY_ID = 'comp-dhismomart';
export const BRANCH_1_ID = 'branch-km4';
export const BRANCH_2_ID = 'branch-bak';
export const LOC_CENTRAL_ID = 'loc-central';
export const LOC_BR1_ID = 'loc-br1';
export const LOC_BR2_ID = 'loc-br2';
export const LOC_ONLINE_ID = 'loc-online';
export const LOC_TRANSIT_ID = 'loc-transit';
export const LOC_DAMAGED_ID = 'loc-damaged';
export const TERM_KM4_ID = 'term-km4-01';
export const TERM_BAK_ID = 'term-bak-01';

function ensureBaselineSystemData(db: DatabaseSync): void {
  const existing = db.prepare('SELECT id, name FROM companies WHERE id = ?').get(COMPANY_ID) as { id: string; name: string } | undefined;
  if (existing) {
    if (existing.name.includes('DhismoMart')) {
      db.prepare(`UPDATE companies SET name = 'Maasha Allah Building Materials (MBM)', receipt_footer = 'Mahadsanid! MBM Maasha Allah Building Materials — Build Better, Build Stronger.' WHERE id = ?`).run(COMPANY_ID);
    }
    return;
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      INSERT INTO companies (id, name, currency, timezone, allow_negative_stock, valuation_method, expense_approval_threshold_cents, delivery_fee_cents, free_delivery_threshold_cents)
      VALUES (?, 'Maasha Allah Building Materials (MBM)', 'USD', 'Africa/Mogadishu', 0, 'WEIGHTED_AVERAGE', 50000, 1500, 30000)
    `).run(COMPANY_ID);

    // 2 Branches
    db.prepare(`INSERT INTO branches (id, company_id, code, name, address, phone) VALUES (?, ?, 'BR-KM4', 'Laanta 1 — KM4', 'Wadada Maka Al Mukarama, KM4, Muqdisho', '+252 61 510 1001')`).run(BRANCH_1_ID, COMPANY_ID);
    db.prepare(`INSERT INTO branches (id, company_id, code, name, address, phone) VALUES (?, ?, 'BR-BAK', 'Laanta 2 — Bakaaraha', 'Suuqa Bakaaraha, Qaybta Dhismaha, Muqdisho', '+252 61 510 2002')`).run(BRANCH_2_ID, COMPANY_ID);

    // Stock Locations
    const locations = [
      [LOC_CENTRAL_ID, null, 'LOC-CENTRAL', 'Bakhaar Dhexe (Central Warehouse)', 'central_warehouse'],
      [LOC_BR1_ID, BRANCH_1_ID, 'LOC-BR1', 'Bakhaarka Laanta 1 (KM4)', 'branch_stock'],
      [LOC_BR2_ID, BRANCH_2_ID, 'LOC-BR2', 'Bakhaarka Laanta 2 (Bakaaraha)', 'branch_stock'],
      [LOC_ONLINE_ID, null, 'LOC-ONLINE', 'Online Fulfillment Hub', 'online_fulfillment'],
      [LOC_TRANSIT_ID, null, 'LOC-TRANSIT', 'Transit (In-Flight)', 'transit'],
      [LOC_DAMAGED_ID, null, 'LOC-DAMAGED', 'Damaged / Quarantine', 'damaged'],
    ] as const;
    for (const [id, branchId, code, name, type] of locations) {
      db.prepare(`INSERT INTO stock_locations (id, company_id, branch_id, code, name, location_type) VALUES (?, ?, ?, ?, ?, ?)`).run(id, COMPANY_ID, branchId, code, name, type);
    }

    // POS Terminals
    db.prepare(`INSERT INTO pos_terminals (id, company_id, code, name, branch_id, stock_location_id) VALUES (?, ?, 'POS-KM4-01', 'Counter 1 — KM4', ?, ?)`).run(TERM_KM4_ID, COMPANY_ID, BRANCH_1_ID, LOC_BR1_ID);
    db.prepare(`INSERT INTO pos_terminals (id, company_id, code, name, branch_id, stock_location_id) VALUES (?, ?, 'POS-BAK-01', 'Counter 1 — Bakaaraha', ?, ?)`).run(TERM_BAK_ID, COMPANY_ID, BRANCH_2_ID, LOC_BR2_ID);

    // Permissions & Roles
    const allPerms = [
      'products.view', 'products.create', 'products.update', 'products.cost.view',
      'inventory.view', 'inventory.receive', 'inventory.adjust', 'inventory.transfer',
      'purchasing.view', 'purchasing.manage',
      'sales.pos.create', 'sales.view', 'sales.refund', 'sales.discount.approve',
      'orders.online.view', 'orders.online.fulfill', 'orders.online.cancel',
      'customers.view', 'customers.manage', 'customers.credit.collect',
      'finance.payments.view', 'finance.reconcile', 'finance.expenses.create', 'finance.expenses.approve',
      'accounting.journals.create', 'accounting.journals.post', 'accounting.reports.view',
      'users.manage', 'settings.manage', 'audit.view',
    ];
    for (const p of allPerms) {
      db.prepare(`INSERT INTO permissions (id, key, description) VALUES (?, ?, ?)`).run(`perm-${p}`, p, p);
    }

    const roleDefs: Array<{ id: string; key: string; name: string; desc: string; perms: string[] }> = [
      { id: 'role-owner', key: 'owner', name: 'Owner', desc: 'Full system access, Secondary Verification PIN & approvals (TOTP/WebAuthn pending)', perms: allPerms },
      { id: 'role-admin', key: 'admin', name: 'Admin', desc: 'Operations, catalog, inventory & staff assignments', perms: allPerms.filter(p => p !== 'settings.manage') },
      {
        id: 'role-branch-mgr', key: 'branch_manager', name: 'Branch Manager', desc: 'Assigned branch POS, sessions, reports & transfers',
        perms: ['products.view', 'inventory.view', 'inventory.transfer', 'sales.pos.create', 'sales.view', 'sales.refund', 'sales.discount.approve', 'customers.view', 'customers.credit.collect', 'finance.expenses.create', 'accounting.reports.view'],
      },
      {
        id: 'role-cashier', key: 'cashier', name: 'Cashier', desc: 'Assigned terminal POS checkout & cash sessions',
        perms: ['products.view', 'sales.pos.create', 'sales.view', 'sales.refund', 'customers.view'],
      },
      {
        id: 'role-inventory', key: 'inventory_staff', name: 'Inventory Staff', desc: 'Receiving, transfers, counts & adjustments',
        perms: ['products.view', 'inventory.view', 'inventory.receive', 'inventory.adjust', 'inventory.transfer', 'orders.online.view', 'orders.online.fulfill', 'purchasing.view'],
      },
      {
        id: 'role-purchasing', key: 'purchasing_staff', name: 'Purchasing Staff', desc: 'Suppliers, purchase orders & goods receipts',
        perms: ['products.view', 'products.cost.view', 'inventory.view', 'inventory.receive', 'purchasing.view', 'purchasing.manage'],
      },
      {
        id: 'role-accountant', key: 'accountant', name: 'Accountant', desc: 'Payments, receivables, expenses, journals & financial reports',
        perms: ['products.view', 'products.cost.view', 'sales.view', 'customers.view', 'customers.credit.collect', 'finance.payments.view', 'finance.reconcile', 'finance.expenses.create', 'finance.expenses.approve', 'accounting.journals.create', 'accounting.journals.post', 'accounting.reports.view'],
      },
      { id: 'role-customer', key: 'customer', name: 'Online Customer', desc: 'Public storefront & own order history', perms: [] },
    ];

    for (const r of roleDefs) {
      db.prepare(`INSERT INTO roles (id, key, name, description) VALUES (?, ?, ?, ?)`).run(r.id, r.key, r.name, r.desc);
      for (const permKey of r.perms) {
        db.prepare(`INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)`).run(r.id, `perm-${permKey}`);
      }
    }

    // Baseline Categories
    const cats = [
      ['cat-cement', 'Cement & Concrete', 'cement-concrete', 1],
      ['cat-steel', 'Steel & Rebar', 'steel-rebar', 2],
      ['cat-timber', 'Timber & Plywood', 'timber-plywood', 3],
      ['cat-plumbing', 'Pipes & Plumbing', 'pipes-plumbing', 4],
      ['cat-roofing', 'Roofing & Cladding', 'roofing-cladding', 5],
      ['cat-finishing', 'Masonry & Finishing', 'masonry-finishing', 6],
    ] as const;
    for (const [id, name, slug, order] of cats) {
      db.prepare(`INSERT INTO categories (id, company_id, name, slug, sort_order) VALUES (?, ?, ?, ?, ?)`).run(id, COMPANY_ID, name, slug, order);
    }

    // Baseline Chart of Accounts
    const accounts = [
      ['acc-1000', '1000', 'Cash on Hand', 'ASSET', 'DEBIT'],
      ['acc-1010', '1010', 'ZAAD Merchant Clearing', 'ASSET', 'DEBIT'],
      ['acc-1100', '1100', 'Accounts Receivable', 'ASSET', 'DEBIT'],
      ['acc-1200', '1200', 'Inventory Asset', 'ASSET', 'DEBIT'],
      ['acc-2000', '2000', 'Accounts Payable', 'LIABILITY', 'CREDIT'],
      ['acc-3000', '3000', 'Owner Equity & Opening Capital', 'EQUITY', 'CREDIT'],
      ['acc-4000', '4000', 'Sales Revenue', 'REVENUE', 'CREDIT'],
      ['acc-4100', '4100', 'Sales Returns & Allowances', 'REVENUE', 'DEBIT'],
      ['acc-5000', '5000', 'Cost of Goods Sold (COGS)', 'COGS', 'DEBIT'],
      ['acc-6000', '6000', 'Operating Expenses', 'EXPENSE', 'DEBIT'],
      ['acc-6100', '6100', 'Inventory Shrinkage & Adjustments', 'EXPENSE', 'DEBIT'],
    ] as const;
    for (const [id, code, name, type, side] of accounts) {
      db.prepare(`INSERT INTO accounts (id, company_id, code, name, account_type, normal_side) VALUES (?, ?, ?, ?, ?, ?)`).run(id, COMPANY_ID, code, name, type, side);
    }

    // Baseline Expense Categories
    db.prepare(`INSERT INTO expense_categories (id, company_id, name) VALUES ('expcat-fuel', ?, 'Transport & Delivery Fuel')`).run(COMPANY_ID);
    db.prepare(`INSERT INTO expense_categories (id, company_id, name) VALUES ('expcat-rent', ?, 'Warehouse & Branch Rent')`).run(COMPANY_ID);
    db.prepare(`INSERT INTO expense_categories (id, company_id, name) VALUES ('expcat-util', ?, 'Electricity & Utilities')`).run(COMPANY_ID);

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function seedDemoData(db: DatabaseSync): { seeded: boolean; reason?: string } {
  if (isProductionEnvironment()) {
    throw new Error('Demo seeding is strictly prohibited in production.');
  }

  ensureBaselineSystemData(db);

  const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
  const productCount = (db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number }).c;
  if (userCount > 0 || productCount > 0) {
    return { seeded: false, reason: 'Database already contains user or product records; existing data preserved.' };
  }

  const now = new Date().toISOString();
  const daysAgo = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Demo Customers (including credit contractors & online customer)
    const cust1 = 'cust-barwaaqo';
    const cust2 = 'cust-banaadir';
    const cust3 = 'cust-amina';
    db.prepare(`
      INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
      VALUES (?, ?, 'Barwaaqo Construction Co.', '+252 61 555 0101', 'procurement@barwaaqobuild.so', 'Hodan District, Muqdisho', 1500000, 30, ?)
    `).run(cust1, COMPANY_ID, daysAgo(45));
    db.prepare(`
      INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
      VALUES (?, ?, 'Banaadir Civil Works Ltd', '+252 61 555 0202', 'accounts@banaadircivil.so', 'Wadajir District, Muqdisho', 800000, 15, ?)
    `).run(cust2, COMPANY_ID, daysAgo(40));
    db.prepare(`
      INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
      VALUES (?, ?, 'Amina Hassan Mohamed', '+252 61 555 0303', 'amina@customer.so', 'Taleex, Hodan, Muqdisho', 0, 0, ?)
    `).run(cust3, COMPANY_ID, daysAgo(20));

    // Demo Users (development & test only)
    const demoPassHash = hashPassword('Dhismo@2026');
    const ownerMfaHash = hashPassword('2026');
    const users = [
      { id: 'user-owner', email: 'owner@dhismomart.so', name: 'Eng. Farah Warsame (Owner)', phone: '+252 61 500 0001', roleId: 'role-owner', mfa: 1, mfaPin: ownerMfaHash, custId: null, branches: [BRANCH_1_ID, BRANCH_2_ID], terminals: [TERM_KM4_ID, TERM_BAK_ID] },
      { id: 'user-mgr-km4', email: 'manager.km4@dhismomart.so', name: 'Halima Abdi (Manager KM4)', phone: '+252 61 500 0002', roleId: 'role-branch-mgr', mfa: 0, mfaPin: null, custId: null, branches: [BRANCH_1_ID], terminals: [TERM_KM4_ID] },
      { id: 'user-cashier-km4', email: 'cashier.km4@dhismomart.so', name: 'Liban Omar (Cashier KM4)', phone: '+252 61 500 0003', roleId: 'role-cashier', mfa: 0, mfaPin: null, custId: null, branches: [BRANCH_1_ID], terminals: [TERM_KM4_ID] },
      { id: 'user-cashier-bak', email: 'cashier.bak@dhismomart.so', name: 'Fartun Ali (Cashier Bakaaraha)', phone: '+252 61 500 0004', roleId: 'role-cashier', mfa: 0, mfaPin: null, custId: null, branches: [BRANCH_2_ID], terminals: [TERM_BAK_ID] },
      { id: 'user-inv', email: 'inventory@dhismomart.so', name: 'Khadar Yusuf (Inventory)', phone: '+252 61 500 0005', roleId: 'role-inventory', mfa: 0, mfaPin: null, custId: null, branches: [BRANCH_1_ID, BRANCH_2_ID], terminals: [] },
      { id: 'user-acc', email: 'accountant@dhismomart.so', name: 'Naima Jama (Accountant)', phone: '+252 61 500 0006', roleId: 'role-accountant', mfa: 1, mfaPin: ownerMfaHash, custId: null, branches: [BRANCH_1_ID, BRANCH_2_ID], terminals: [] },
      { id: 'user-cust-amina', email: 'amina@customer.so', name: 'Amina Hassan Mohamed', phone: '+252 61 555 0303', roleId: 'role-customer', mfa: 0, mfaPin: null, custId: cust3, branches: [], terminals: [] },
    ];
    for (const u of users) {
      db.prepare(`
        INSERT INTO users (id, company_id, email, full_name, phone, password_hash, role_id, mfa_enabled, mfa_pin_hash, customer_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(u.id, COMPANY_ID, u.email, u.name, u.phone, demoPassHash, u.roleId, u.mfa, u.mfaPin, u.custId, now);
      for (const b of u.branches) {
        db.prepare(`INSERT INTO user_branch_assignments (user_id, branch_id) VALUES (?, ?)`).run(u.id, b);
      }
      for (const t of u.terminals) {
        db.prepare(`INSERT INTO user_terminal_assignments (user_id, terminal_id) VALUES (?, ?)`).run(u.id, t);
      }
    }

    // Demo Products
    const products = [
      {
        id: 'prod-cem-425',
        catId: 'cat-cement',
        sku: 'CEM-OPC-50',
        barcode: '629100001001',
        name: 'Portland Cement 42.5N (50kg Bag)',
        desc: 'High-strength ordinary Portland cement formulated for structural columns, foundations, slabs, and heavy-duty masonry.',
        baseUnit: 'bag',
        salePrice: 850,
        cost: 680,
        reorder: 150000,
        img: '/src/assets/images/product_portland_cement_1796049754512.jpg',
        altUnits: [
          { id: 'pu-cem-ton', name: 'ton (20 bags)', factorMilli: 20000, price: 16500 },
          { id: 'pu-cem-pal', name: 'pallet (40 bags)', factorMilli: 40000, price: 32600 },
        ],
        stock: { central: 420000, br1: 110000, br2: 85000, online: 40000 },
      },
      {
        id: 'prod-reb-12',
        catId: 'cat-steel',
        sku: 'STL-REB-12MM',
        barcode: '629100002012',
        name: 'Deformed Steel Rebar 12mm × 12m',
        desc: 'BS 4449 Grade B500B ribbed reinforcing steel bar for reinforced concrete beams, footings, and multi-storey slabs.',
        baseUnit: 'piece',
        salePrice: 925,
        cost: 740,
        reorder: 100000,
        img: '/src/assets/images/product_deformed_rebar_1796049754637.jpg',
        altUnits: [
          { id: 'pu-reb12-bdl', name: 'bundle (10 pcs)', factorMilli: 10000, price: 9000 },
        ],
        stock: { central: 360000, br1: 70000, br2: 55000, online: 25000 },
      },
      {
        id: 'prod-reb-16',
        catId: 'cat-steel',
        sku: 'STL-REB-16MM',
        barcode: '629100002016',
        name: 'Deformed Steel Rebar 16mm × 12m',
        desc: 'Heavy-gauge 16mm high-tensile structural steel rebar engineered for primary load-bearing frames and bridge decks.',
        baseUnit: 'piece',
        salePrice: 1640,
        cost: 1320,
        reorder: 60000,
        img: '/src/assets/images/product_deformed_rebar_1796049754637.jpg',
        altUnits: [
          { id: 'pu-reb16-bdl', name: 'bundle (5 pcs)', factorMilli: 5000, price: 8000 },
        ],
        stock: { central: 180000, br1: 40000, br2: 32000, online: 15000 },
      },
      {
        id: 'prod-ply-18',
        catId: 'cat-timber',
        sku: 'TMB-PLY-18MM',
        barcode: '629100003018',
        name: 'Marine Structural Plywood 18mm (4×8 ft)',
        desc: 'Water-resistant phenolic-bonded hardwood plywood sheets ideal for concrete formwork shuttering and structural decking.',
        baseUnit: 'sheet',
        salePrice: 2850,
        cost: 2200,
        reorder: 40000,
        img: '/src/assets/images/product_marine_plywood_1796049754871.jpg',
        altUnits: [
          { id: 'pu-ply-stk', name: 'stack (10 sheets)', factorMilli: 10000, price: 27800 },
        ],
        stock: { central: 140000, br1: 35000, br2: 24000, online: 15000 },
      },
      {
        id: 'prod-pvc-110',
        catId: 'cat-plumbing',
        sku: 'PLB-PVC-110',
        barcode: '629100004110',
        name: 'Schedule 40 PVC Drainage Pipe 110mm × 6m',
        desc: 'Heavy-wall UV-stabilized rigid PVC pipe for main drainage, sewer lines, and commercial storm-water systems.',
        baseUnit: 'piece',
        salePrice: 1480,
        cost: 1120,
        reorder: 50000,
        img: '/src/assets/images/product_pvc_pipes_1796049754899.jpg',
        altUnits: [
          { id: 'pu-pvc-m', name: 'meter (cut)', factorMilli: 167, price: 275 },
        ],
        stock: { central: 200000, br1: 45000, br2: 30000, online: 20000 },
      },
      {
        id: 'prod-rof-28g',
        catId: 'cat-roofing',
        sku: 'ROF-GAL-28G',
        barcode: '629100005028',
        name: 'Corrugated Galvanized Roofing Sheet 28G (3m)',
        desc: 'Zinc-coated anti-corrosion steel roofing profile engineered for coastal humidity and commercial warehouse spans.',
        baseUnit: 'sheet',
        salePrice: 1320,
        cost: 980,
        reorder: 80000,
        img: '/src/assets/images/product_roofing_sheets_1796049755376.jpg',
        altUnits: [
          { id: 'pu-rof-bdl', name: 'pack (20 sheets)', factorMilli: 20000, price: 25600 },
        ],
        stock: { central: 320000, br1: 60000, br2: 50000, online: 30000 },
      },
      {
        id: 'prod-blk-20',
        catId: 'cat-finishing',
        sku: 'MSN-BLK-200',
        barcode: '629100006200',
        name: 'Hollow Concrete Masonry Block 20cm',
        desc: 'Vibrated load-bearing 200mm hollow concrete block with uniform compressive strength for perimeter and partition walls.',
        baseUnit: 'piece',
        salePrice: 135,
        cost: 95,
        reorder: 500000,
        img: null,
        altUnits: [
          { id: 'pu-blk-pal', name: 'pallet (100 pcs)', factorMilli: 100000, price: 13000 },
        ],
        stock: { central: 1800000, br1: 350000, br2: 250000, online: 100000 },
      },
      {
        id: 'prod-tmb-4x2',
        catId: 'cat-timber',
        sku: 'TMB-KILN-4X2',
        barcode: '629100003042',
        name: 'Kiln-Dried Structural Timber 50×100mm × 4m',
        desc: 'Stress-graded treated pine framing beam for roof trusses, scaffolding, and interior partitions.',
        baseUnit: 'piece',
        salePrice: 780,
        cost: 590,
        reorder: 70000,
        img: null,
        altUnits: [],
        stock: { central: 240000, br1: 50000, br2: 40000, online: 20000 },
      },
    ];

    let openingInventoryValueCents = 0;

    for (const p of products) {
      db.prepare(`
        INSERT INTO products (id, company_id, category_id, sku, barcode, name, description, base_unit, sale_price_cents, cost_cents, reorder_level_milli, image_url, is_published, is_active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)
      `).run(p.id, COMPANY_ID, p.catId, p.sku, p.barcode, p.name, p.desc, p.baseUnit, p.salePrice, p.cost, p.reorder, p.img, daysAgo(60));

      for (const au of p.altUnits) {
        db.prepare(`
          INSERT INTO product_units (id, product_id, unit_name, conversion_factor_milli, sale_price_cents)
          VALUES (?, ?, ?, ?, ?)
        `).run(au.id, p.id, au.name, au.factorMilli, au.price);
      }

      const locMap: Array<[string, number]> = [
        [LOC_CENTRAL_ID, p.stock.central],
        [LOC_BR1_ID, p.stock.br1],
        [LOC_BR2_ID, p.stock.br2],
        [LOC_ONLINE_ID, p.stock.online],
        [LOC_TRANSIT_ID, 0],
        [LOC_DAMAGED_ID, 0],
      ];

      for (const [locId, qtyMilli] of locMap) {
        db.prepare(`
          INSERT INTO stock_balances (id, company_id, product_id, location_id, quantity_on_hand_milli, quantity_reserved_milli, updated_at)
          VALUES (?, ?, ?, ?, ?, 0, ?)
        `).run(newId(), COMPANY_ID, p.id, locId, qtyMilli, daysAgo(60));

        if (qtyMilli > 0) {
          openingInventoryValueCents += Math.round((qtyMilli * p.cost) / 1000);
          db.prepare(`
            INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at)
            VALUES (?, ?, ?, ?, 'PURCHASE_RECEIPT', ?, 0, ?, 'OPENING_BALANCE', 'OB-2026-001', 'Initial opening stock balance', 'user-owner', ?)
          `).run(newId(), COMPANY_ID, p.id, locId, qtyMilli, p.cost, daysAgo(60));
        }
      }
    }

    // Opening Inventory Accounting Journal (Balanced!)
    const obJeId = 'je-opening-001';
    db.prepare(`
      INSERT INTO journal_entries (id, company_id, entry_number, source_type, source_id, description, status, posted_by, posted_at)
      VALUES (?, ?, 'JE-2026-0001', 'OPENING_BALANCE', 'OB-2026-001', 'Opening inventory valuation and owner capital', 'posted', 'user-owner', ?)
    `).run(obJeId, COMPANY_ID, daysAgo(60));
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-1200', ?, 0, 'Opening stock asset')`).run(newId(), obJeId, openingInventoryValueCents);
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-3000', 0, ?, 'Owner opening equity')`).run(newId(), obJeId, openingInventoryValueCents);

    // Suppliers + Sample Approved Purchase Order
    db.prepare(`INSERT INTO suppliers (id, company_id, name, phone, email, address, notes) VALUES ('sup-horyaal', ?, 'Horyaal Cement & Steel Imports', '+252 61 522 8800', 'sales@horyaalimports.so', 'Mogadishu Port Zone', 'Primary bulk cement & rebar importer')`).run(COMPANY_ID);
    db.prepare(`INSERT INTO suppliers (id, company_id, name, phone, email, address, notes) VALUES ('sup-xeeb', ?, 'Xeeb Timber & Hardware Wholesale', '+252 61 533 9900', 'orders@xeebhardware.so', 'KM4 Industrial Rd', 'Plywood, timber & PVC pipe distributor')`).run(COMPANY_ID);

    db.prepare(`
      INSERT INTO purchase_orders (id, company_id, po_number, supplier_id, status, expected_date, total_cents, notes, created_by, approved_by, created_at)
      VALUES ('po-seed-001', ?, 'PO-2026-001', 'sup-horyaal', 'approved', ?, 628000, 'Monthly restock for Bakhaar Dhexe', 'user-owner', 'user-owner', ?)
    `).run(COMPANY_ID, new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10), daysAgo(3));
    db.prepare(`INSERT INTO purchase_order_items (id, po_id, product_id, ordered_qty_milli, received_qty_milli, unit_cost_cents) VALUES ('poi-seed-1', 'po-seed-001', 'prod-cem-425', 500000, 0, 680)`).run();
    db.prepare(`INSERT INTO purchase_order_items (id, po_id, product_id, ordered_qty_milli, received_qty_milli, unit_cost_cents) VALUES ('poi-seed-2', 'po-seed-001', 'prod-reb-12', 400000, 0, 720)`).run();

    // Seed an Open POS Session at KM4 & Sample Credit Sale
    const openSessId = 'sess-km4-open';
    db.prepare(`
      INSERT INTO pos_sessions (id, company_id, terminal_id, branch_id, stock_location_id, cashier_id, status, opening_cash_cents, cash_in_cents, cash_out_cents, expected_cash_cents, opened_at)
      VALUES (?, ?, ?, ?, ?, 'user-cashier-km4', 'open', 50000, 0, 0, 50000, ?)
    `).run(openSessId, COMPANY_ID, TERM_KM4_ID, BRANCH_1_ID, LOC_BR1_ID, daysAgo(0));

    const creditSaleId = 'sale-seed-credit-1';
    const creditTotalCents = 185000;
    const creditCogsCents = 148000;
    db.prepare(`
      INSERT INTO sales (id, company_id, sale_number, channel, branch_id, stock_location_id, pos_session_id, terminal_id, cashier_id, customer_id, subtotal_cents, discount_cents, total_cents, paid_cents, credit_cents, status, created_at)
      VALUES (?, ?, 'POS-KM4-2026001', 'POS', ?, ?, ?, ?, 'user-cashier-km4', ?, ?, 0, ?, 0, ?, 'posted', ?)
    `).run(creditSaleId, COMPANY_ID, BRANCH_1_ID, LOC_BR1_ID, openSessId, TERM_KM4_ID, cust1, creditTotalCents, creditTotalCents, creditTotalCents, daysAgo(25));
    db.prepare(`
      INSERT INTO sale_items (id, sale_id, product_id, sku, product_name, unit_name, qty_milli, conversion_factor_milli, base_qty_milli, unit_price_cents, unit_cost_cents, discount_cents, line_total_cents)
      VALUES (?, ?, 'prod-reb-12', 'STL-REB-12MM', 'Deformed Steel Rebar 12mm × 12m', 'piece', 200000, 1000, 200000, 925, 740, 0, ?)
    `).run(newId(), creditSaleId, creditTotalCents);
    db.prepare(`
      INSERT INTO sale_payments (id, sale_id, method, amount_cents, reference, created_at)
      VALUES (?, ?, 'CREDIT', ?, 'NET-30', ?)
    `).run(newId(), creditSaleId, creditTotalCents, daysAgo(25));
    db.prepare(`
      INSERT INTO customer_ledger_entries (id, company_id, customer_id, entry_type, reference_type, reference_id, invoice_number, debit_cents, credit_cents, due_date, notes, actor_id, created_at)
      VALUES (?, ?, ?, 'INVOICE', 'SALE', ?, 'POS-KM4-2026001', ?, 0, ?, 'Credit invoice Net 30', 'user-cashier-km4', ?)
    `).run(newId(), COMPANY_ID, cust1, creditSaleId, creditTotalCents, daysAgo(5), daysAgo(25));

    const jeSale1 = 'je-seed-sale-1';
    db.prepare(`
      INSERT INTO journal_entries (id, company_id, entry_number, source_type, source_id, description, status, posted_by, posted_at)
      VALUES (?, ?, 'JE-2026-0002', 'POS_SALE', ?, 'POS Credit Sale POS-KM4-2026001', 'posted', 'user-cashier-km4', ?)
    `).run(jeSale1, COMPANY_ID, creditSaleId, daysAgo(25));
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-1100', ?, 0, 'Accounts Receivable — Barwaaqo Construction')`).run(newId(), jeSale1, creditTotalCents);
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-4000', 0, ?, 'POS Sales Revenue')`).run(newId(), jeSale1, creditTotalCents);
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-5000', ?, 0, 'COGS — Deformed Rebar 12mm')`).run(newId(), jeSale1, creditCogsCents);
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-1200', 0, ?, 'Inventory relief')`).run(newId(), jeSale1, creditCogsCents);

    // Seed Sample Posted Expense
    const expId = 'exp-seed-001';
    db.prepare(`
      INSERT INTO expenses (id, company_id, expense_number, category_id, branch_id, vendor_name, payment_method, amount_cents, expense_date, notes, status, created_by, approved_by, posted_by, created_at)
      VALUES (?, ?, 'EXP-2026-001', 'expcat-util', ?, 'Banaadir Electric Power', 'ZAAD', 24000, ?, 'Monthly branch utility bill', 'posted', 'user-mgr-km4', 'user-owner', 'user-acc', ?)
    `).run(expId, COMPANY_ID, BRANCH_1_ID, daysAgo(4).slice(0, 10), daysAgo(4));
    const jeExp = 'je-seed-exp-1';
    db.prepare(`
      INSERT INTO journal_entries (id, company_id, entry_number, source_type, source_id, description, status, posted_by, posted_at)
      VALUES (?, ?, 'JE-2026-0003', 'EXPENSE', ?, 'Posted Expense EXP-2026-001', 'posted', 'user-acc', ?)
    `).run(jeExp, COMPANY_ID, expId, daysAgo(4));
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-6000', 24000, 0, 'Utilities — Laanta 1 KM4')`).run(newId(), jeExp);
    db.prepare(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, 'acc-1010', 0, 24000, 'Paid via ZAAD')`).run(newId(), jeExp);

    // Seed 1 Paid Online Order ready for fulfillment in ERP
    const ordId = 'ord-seed-001';
    const ordNum = 'DM-2026-1001';
    const payRef = 'ZAAD-REF-1001';
    db.prepare(`
      INSERT INTO online_orders (id, company_id, order_number, customer_id, customer_name, customer_phone, delivery_address, notes, branch_id, pos_session_id, fulfillment_location_id, status, subtotal_cents, delivery_fee_cents, total_cents, payment_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Amina Hassan Mohamed', '+252 61 555 0303', 'Taleex, Hodan District, Near Masjid Salaama', 'Call 15 minutes before arrival', NULL, NULL, ?, 'paid', 34000, 0, 34000, ?, ?, ?)
    `).run(ordId, COMPANY_ID, ordNum, cust3, LOC_CENTRAL_ID, payRef, daysAgo(1), daysAgo(1));
    db.prepare(`
      INSERT INTO online_order_items (id, order_id, product_id, sku, product_name, unit_name, qty_milli, conversion_factor_milli, base_qty_milli, unit_price_cents, unit_cost_cents, line_total_cents)
      VALUES (?, ?, 'prod-cem-425', 'CEM-OPC-50', 'Portland Cement 42.5N (50kg Bag)', 'bag', 40000, 1000, 40000, 850, 680, 34000)
    `).run(newId(), ordId);
    db.prepare(`INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at) VALUES (?, ?, NULL, 'pending_payment', NULL, 'Online Checkout', 'Order created', ?)`).run(newId(), ordId, daysAgo(1));
    db.prepare(`INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at) VALUES (?, ?, 'pending_payment', 'paid', NULL, 'ZAAD Webhook', 'Verified ZAAD provider transaction', ?)`).run(newId(), ordId, daysAgo(1));
    db.prepare(`
      INSERT INTO payments (id, company_id, payment_ref, channel, method, amount_cents, currency, status, provider_tx_id, online_order_id, customer_id, provider_settled, created_at, verified_at)
      VALUES (?, ?, ?, 'ONLINE', 'ZAAD', 34000, 'USD', 'succeeded', 'ZAAD-TX-998801', ?, ?, 1, ?, ?)
    `).run(newId(), COMPANY_ID, payRef, ordId, cust3, daysAgo(1), daysAgo(1));
    db.prepare(`
      INSERT INTO stock_reservations (id, company_id, order_id, product_id, location_id, qty_base_milli, status, created_at)
      VALUES (?, ?, ?, 'prod-cem-425', ?, 40000, 'active', ?)
    `).run(newId(), COMPANY_ID, ordId, LOC_CENTRAL_ID, daysAgo(1));
    db.prepare(`
      UPDATE stock_balances SET quantity_reserved_milli = quantity_reserved_milli + 40000, updated_at = ?
      WHERE company_id = ? AND product_id = 'prod-cem-425' AND location_id = ?
    `).run(daysAgo(1), COMPANY_ID, LOC_CENTRAL_ID);
    db.prepare(`
      INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at)
      VALUES (?, ?, 'prod-cem-425', ?, 'ONLINE_RESERVE', 0, 40000, 680, 'ONLINE_ORDER', ?, 'Online order payment verified', NULL, ?)
    `).run(newId(), COMPANY_ID, LOC_CENTRAL_ID, ordId, daysAgo(1));

    db.prepare(`
      INSERT INTO audit_logs (id, company_id, actor_id, actor_name, action, record_type, record_id, after_json, created_at)
      VALUES (?, ?, 'user-owner', 'Eng. Farah Warsame (Owner)', 'DEMO_DATA_SEEDED', 'company', ?, '{"currency":"USD","branches":2}', ?)
    `).run(newId(), COMPANY_ID, COMPANY_ID, daysAgo(60));

    db.exec('COMMIT;');
    return { seeded: true };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export class OwnerBootstrapError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'BOOTSTRAP_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hasOwnerAccount(db: DatabaseSync): boolean {
  const row = db.prepare(`
    SELECT u.id
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE r.key = 'owner'
    LIMIT 1
  `).get() as { id: string } | undefined;
  return Boolean(row);
}

const DISALLOWED_PASSWORDS = new Set([
  'dhismo@2026',
  'password123!',
  'admin@123456',
  'owner@123456',
  'qwerty12345!',
]);

const DISALLOWED_PINS = new Set([
  '2026',
  '000000',
  '111111',
  '123456',
  '654321',
  '012345',
  '12345678',
  '20262026',
]);

export function validateStrongPassword(password: string): string | null {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) {
    return 'Password must be between 10 and 128 characters.';
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return 'Password must include uppercase, lowercase, a number, and a special character.';
  }
  if (DISALLOWED_PASSWORDS.has(password.toLowerCase())) {
    return 'Password is too weak or matches a known default credential.';
  }
  return null;
}

// NOTE: Password + static Secondary Verification PIN are both knowledge factors.
// True multi-factor authentication (TOTP or WebAuthn) is still required for full MFA compliance.
export function validateSecondaryPin(pin: string): string | null {
  const trimmed = typeof pin === 'string' ? pin.trim() : '';
  if (!/^\d{6,12}$/.test(trimmed)) {
    return 'Secondary Verification PIN must be 6 to 12 digits.';
  }
  if (/^(\d)\1+$/.test(trimmed) || DISALLOWED_PINS.has(trimmed)) {
    return 'Secondary Verification PIN is too predictable. Choose a stronger numeric PIN.';
  }
  return null;
}

export const validateMfaPin = validateSecondaryPin;

export interface BootstrapOwnerInput {
  email: string;
  fullName: string;
  phone?: string;
  password: string;
  mfaPin: string;
}

export function bootstrapInitialOwner(db: DatabaseSync, input: BootstrapOwnerInput): { userId: string; email: string } {
  ensureBaselineSystemData(db);

  const email = input.email.trim().toLowerCase();
  const fullName = input.fullName.trim();
  const phone = input.phone?.trim() || null;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new OwnerBootstrapError('A valid Owner email address is required.', 400, 'VALIDATION_ERROR');
  }
  if (fullName.length < 2 || fullName.length > 120) {
    throw new OwnerBootstrapError('Owner full name must be between 2 and 120 characters.', 400, 'VALIDATION_ERROR');
  }

  const pwdErr = validateStrongPassword(input.password);
  if (pwdErr) {
    throw new OwnerBootstrapError(pwdErr, 400, 'WEAK_PASSWORD');
  }

  const pinErr = validateSecondaryPin(input.mfaPin);
  if (pinErr) {
    throw new OwnerBootstrapError(pinErr, 400, 'WEAK_SECONDARY_PIN');
  }

  const userId = newId();
  const now = new Date().toISOString();
  const passHash = hashPassword(input.password);
  const secondaryPinHash = hashPassword(input.mfaPin.trim());

  db.exec('BEGIN IMMEDIATE;');
  try {
    if (hasOwnerAccount(db)) {
      throw new OwnerBootstrapError('An Owner account already exists. Initial bootstrap can only run once.', 409, 'OWNER_EXISTS');
    }

    const existingEmail = db.prepare(`SELECT id FROM users WHERE lower(email) = lower(?)`).get(email) as { id: string } | undefined;
    if (existingEmail) {
      throw new OwnerBootstrapError('Email is already registered to another user.', 409, 'EMAIL_EXISTS');
    }

    db.prepare(`
      INSERT INTO users (id, company_id, email, full_name, phone, password_hash, role_id, mfa_enabled, mfa_pin_hash, customer_id, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'role-owner', 1, ?, NULL, 1, ?)
    `).run(userId, COMPANY_ID, email, fullName, phone, passHash, secondaryPinHash, now);

    db.prepare(`INSERT INTO user_branch_assignments (user_id, branch_id) VALUES (?, ?)`).run(userId, BRANCH_1_ID);
    db.prepare(`INSERT INTO user_branch_assignments (user_id, branch_id) VALUES (?, ?)`).run(userId, BRANCH_2_ID);
    db.prepare(`INSERT INTO user_terminal_assignments (user_id, terminal_id) VALUES (?, ?)`).run(userId, TERM_KM4_ID);
    db.prepare(`INSERT INTO user_terminal_assignments (user_id, terminal_id) VALUES (?, ?)`).run(userId, TERM_BAK_ID);

    db.prepare(`
      INSERT INTO audit_logs (id, company_id, actor_id, actor_name, action, record_type, record_id, after_json, created_at)
      VALUES (?, ?, ?, ?, 'OWNER_BOOTSTRAPPED', 'user', ?, ?, ?)
    `).run(newId(), COMPANY_ID, userId, fullName, userId, JSON.stringify({ role: 'owner', secondaryPinConfigured: true }), now);

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    if (err instanceof OwnerBootstrapError) {
      throw err;
    }
    const msg = (err as Error).message || '';
    if (/UNIQUE constraint failed/i.test(msg) && /role_id|idx_users_single_owner/i.test(msg)) {
      throw new OwnerBootstrapError('An Owner account already exists. Initial bootstrap can only run once.', 409, 'OWNER_EXISTS');
    }
    throw err;
  }

  return { userId, email };
}

export function bootstrapOwnerFromEnv(db: DatabaseSync): { status: 'skipped' | 'already_exists' | 'created'; userId?: string } {
  const email = process.env.INITIAL_OWNER_EMAIL?.trim() || '';
  const password = process.env.INITIAL_OWNER_PASSWORD || '';
  const secondaryPin = (process.env.INITIAL_OWNER_SECONDARY_PIN ?? process.env.INITIAL_OWNER_MFA_PIN)?.trim() || '';
  const fullName = process.env.INITIAL_OWNER_NAME?.trim() || 'System Owner';
  const phone = process.env.INITIAL_OWNER_PHONE?.trim() || undefined;

  if (!email && !password && !secondaryPin) {
    return { status: 'skipped' };
  }

  if (hasOwnerAccount(db)) {
    return { status: 'already_exists' };
  }

  if (!email || !password || !secondaryPin) {
    throw new OwnerBootstrapError(
      'INITIAL_OWNER_EMAIL, INITIAL_OWNER_PASSWORD, and INITIAL_OWNER_SECONDARY_PIN must all be provided together.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const created = bootstrapInitialOwner(db, {
    email,
    fullName,
    phone,
    password,
    mfaPin: secondaryPin,
  });

  return { status: 'created', userId: created.userId };
}
