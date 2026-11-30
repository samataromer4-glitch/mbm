import type { DatabaseSync } from 'node:sqlite';
import type { AuthUserDTO, ExpenseStatus } from '../../src/domain/types.ts';
import {
  calculateBaseQtyMilli,
  calculateLineTotalCents,
  calculateWeightedAverageCostCents,
  canChargeCredit,
  canFulfillQty,
  canTransitionExpense,
  canTransitionTransfer,
  computeAgingBucket,
} from '../../src/domain/rules.ts';
import { COMPANY_ID, LOC_DAMAGED_ID, LOC_TRANSIT_ID, newId } from '../db.ts';
import {
  getCustomerOutstandingCents,
  nextSequenceNumber,
  postBalancedJournal,
  writeAuditLog,
} from './accountingAndAudit.ts';

function ensureStaffBranchAccess(actor: AuthUserDTO, branchId: string) {
  if (actor.role === 'owner' || actor.role === 'admin' || actor.role === 'accountant' || actor.role === 'inventory_staff') {
    return;
  }
  if (!actor.branchIds.includes(branchId)) {
    throw new Error('Access denied: you are not assigned to this branch.');
  }
}

function ensureStaffTerminalAccess(actor: AuthUserDTO, terminalId: string) {
  if (actor.role === 'owner' || actor.role === 'admin') {
    return;
  }
  if (!actor.terminalIds.includes(terminalId)) {
    throw new Error('Access denied: you are not assigned to this POS terminal.');
  }
}

export function openPosSession(
  db: DatabaseSync,
  actor: AuthUserDTO,
  terminalId: string,
  openingCashCents: number,
) {
  if (openingCashCents < 0) throw new Error('Opening cash cannot be negative.');
  ensureStaffTerminalAccess(actor, terminalId);

  const term = db.prepare(`SELECT * FROM pos_terminals WHERE id = ? AND company_id = ? AND is_active = 1`).get(terminalId, COMPANY_ID) as {
    id: string;
    branch_id: string;
    stock_location_id: string;
    name: string;
  } | undefined;
  if (!term) throw new Error('POS terminal not found or inactive.');
  ensureStaffBranchAccess(actor, term.branch_id);

  const existingOpen = db.prepare(`SELECT id FROM pos_sessions WHERE terminal_id = ? AND status = 'open'`).get(terminalId) as { id: string } | undefined;
  if (existingOpen) {
    throw new Error('This terminal already has an open cash session.');
  }

  const sessId = newId();
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      INSERT INTO pos_sessions (
        id, company_id, terminal_id, branch_id, stock_location_id, cashier_id,
        status, opening_cash_cents, cash_in_cents, cash_out_cents, expected_cash_cents, opened_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 0, 0, ?, ?)
    `).run(sessId, COMPANY_ID, term.id, term.branch_id, term.stock_location_id, actor.id, openingCashCents, openingCashCents, now);

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'POS_SESSION_OPENED',
      recordType: 'pos_session',
      recordId: sessId,
      afterObj: { terminalId: term.id, branchId: term.branch_id, openingCashCents },
    });
    db.exec('COMMIT;');
    return db.prepare(`SELECT * FROM pos_sessions WHERE id = ?`).get(sessId);
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function addCashSessionMovement(
  db: DatabaseSync,
  actor: AuthUserDTO,
  sessionId: string,
  direction: 'in' | 'out',
  amountCents: number,
  reason: string,
) {
  if (amountCents <= 0) throw new Error('Amount must be greater than zero.');
  db.exec('BEGIN IMMEDIATE;');
  try {
    const sess = db.prepare(`SELECT * FROM pos_sessions WHERE id = ? AND company_id = ?`).get(sessionId, COMPANY_ID) as {
      id: string;
      terminal_id: string;
      branch_id: string;
      status: string;
      expected_cash_cents: number;
    } | undefined;
    if (!sess || sess.status !== 'open') throw new Error('Open cash session not found.');
    ensureStaffBranchAccess(actor, sess.branch_id);
    ensureStaffTerminalAccess(actor, sess.terminal_id);

    if (direction === 'in') {
      db.prepare(`
        UPDATE pos_sessions
        SET cash_in_cents = cash_in_cents + ?, expected_cash_cents = expected_cash_cents + ?
        WHERE id = ?
      `).run(amountCents, amountCents, sess.id);
    } else {
      if (sess.expected_cash_cents < amountCents) {
        throw new Error('Insufficient expected cash in drawer for cash-out.');
      }
      db.prepare(`
        UPDATE pos_sessions
        SET cash_out_cents = cash_out_cents + ?, expected_cash_cents = expected_cash_cents - ?
        WHERE id = ?
      `).run(amountCents, amountCents, sess.id);
    }

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: direction === 'in' ? 'POS_CASH_IN' : 'POS_CASH_OUT',
      recordType: 'pos_session',
      recordId: sess.id,
      afterObj: { amountCents, reason },
    });

    db.exec('COMMIT;');
    return db.prepare(`SELECT * FROM pos_sessions WHERE id = ?`).get(sess.id);
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function closePosSession(
  db: DatabaseSync,
  actor: AuthUserDTO,
  sessionId: string,
  countedCashCents: number,
  notes?: string,
) {
  if (countedCashCents < 0) throw new Error('Counted cash cannot be negative.');
  db.exec('BEGIN IMMEDIATE;');
  try {
    const sess = db.prepare(`SELECT * FROM pos_sessions WHERE id = ? AND company_id = ?`).get(sessionId, COMPANY_ID) as {
      id: string;
      terminal_id: string;
      branch_id: string;
      status: string;
      expected_cash_cents: number;
    } | undefined;
    if (!sess || sess.status !== 'open') throw new Error('Open cash session not found.');
    ensureStaffBranchAccess(actor, sess.branch_id);
    ensureStaffTerminalAccess(actor, sess.terminal_id);

    const varianceCents = countedCashCents - sess.expected_cash_cents;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE pos_sessions
      SET status = 'closed', counted_cash_cents = ?, variance_cents = ?, closed_at = ?, close_notes = ?
      WHERE id = ?
    `).run(countedCashCents, varianceCents, now, notes?.trim() || null, sess.id);

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'POS_SESSION_CLOSED',
      recordType: 'pos_session',
      recordId: sess.id,
      afterObj: { expectedCashCents: sess.expected_cash_cents, countedCashCents, varianceCents, notes },
    });

    db.exec('COMMIT;');
    return db.prepare(`SELECT * FROM pos_sessions WHERE id = ?`).get(sess.id);
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export interface PosSaleInput {
  sessionId: string;
  customerId?: string | null;
  discountCents?: number;
  cashPaidCents?: number;
  zaadPaidCents?: number;
  zaadReference?: string;
  creditCents?: number;
  items: Array<{
    productId: string;
    unitName?: string;
    qtyMilli: number;
    lineDiscountCents?: number;
  }>;
}

export function postPosSale(db: DatabaseSync, actor: AuthUserDTO, input: PosSaleInput) {
  if (!input.items || input.items.length === 0) {
    throw new Error('Sale cart cannot be empty.');
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    const sess = db.prepare(`SELECT * FROM pos_sessions WHERE id = ? AND company_id = ?`).get(input.sessionId, COMPANY_ID) as {
      id: string;
      terminal_id: string;
      branch_id: string;
      stock_location_id: string;
      status: string;
    } | undefined;

    if (!sess || sess.status !== 'open') {
      throw new Error('POS sale requires an open cash session.');
    }
    ensureStaffBranchAccess(actor, sess.branch_id);
    ensureStaffTerminalAccess(actor, sess.terminal_id);

    const company = db.prepare(`SELECT allow_negative_stock FROM companies WHERE id = ?`).get(COMPANY_ID) as {
      allow_negative_stock: number;
    };
    const allowNegative = company.allow_negative_stock === 1;
    const now = new Date().toISOString();

    let subtotalCents = 0;
    let totalCostCents = 0;
    const orderDiscountCents = Math.max(0, Math.round(input.discountCents ?? 0));

    if (orderDiscountCents > 0 && !actor.permissions.includes('sales.discount.approve') && orderDiscountCents > 5000) {
      throw new Error('Discounts above $50.00 require Branch Manager or Owner approval.');
    }

    const preparedLines: Array<{
      productId: string;
      sku: string;
      name: string;
      unitName: string;
      qtyMilli: number;
      conversionFactorMilli: number;
      baseQtyMilli: number;
      unitPriceCents: number;
      unitCostCents: number;
      lineDiscountCents: number;
      lineTotalCents: number;
    }> = [];

    for (const reqItem of input.items) {
      if (reqItem.qtyMilli <= 0) throw new Error('Quantity must be positive.');
      const product = db.prepare(`
        SELECT id, sku, name, base_unit, sale_price_cents, cost_cents, is_active
        FROM products WHERE id = ? AND company_id = ?
      `).get(reqItem.productId, COMPANY_ID) as {
        id: string;
        sku: string;
        name: string;
        base_unit: string;
        sale_price_cents: number;
        cost_cents: number;
        is_active: number;
      } | undefined;

      if (!product || product.is_active !== 1) {
        throw new Error(`Product ${reqItem.productId} is inactive or missing.`);
      }

      let unitName = product.base_unit;
      let conversionFactorMilli = 1000;
      let unitPriceCents = product.sale_price_cents;

      if (reqItem.unitName && reqItem.unitName !== product.base_unit) {
        const alt = db.prepare(`
          SELECT unit_name, conversion_factor_milli, sale_price_cents
          FROM product_units WHERE product_id = ? AND unit_name = ?
        `).get(product.id, reqItem.unitName) as {
          unit_name: string;
          conversion_factor_milli: number;
          sale_price_cents: number;
        } | undefined;
        if (!alt) throw new Error(`Invalid unit ${reqItem.unitName} for ${product.name}`);
        unitName = alt.unit_name;
        conversionFactorMilli = alt.conversion_factor_milli;
        unitPriceCents = alt.sale_price_cents;
      }

      const baseQtyMilli = calculateBaseQtyMilli(reqItem.qtyMilli, conversionFactorMilli);
      const bal = db.prepare(`
        SELECT quantity_on_hand_milli, quantity_reserved_milli
        FROM stock_balances
        WHERE company_id = ? AND product_id = ? AND location_id = ?
      `).get(COMPANY_ID, product.id, sess.stock_location_id) as {
        quantity_on_hand_milli: number;
        quantity_reserved_milli: number;
      } | undefined;

      const onHand = bal?.quantity_on_hand_milli ?? 0;
      const reserved = bal?.quantity_reserved_milli ?? 0;
      if (!canFulfillQty(onHand, reserved, baseQtyMilli, allowNegative)) {
        throw new Error(`Insufficient branch stock for ${product.name}.`);
      }

      const lineDiscountCents = Math.max(0, Math.round(reqItem.lineDiscountCents ?? 0));
      const lineTotalCents = calculateLineTotalCents(reqItem.qtyMilli, unitPriceCents, lineDiscountCents);
      subtotalCents += lineTotalCents;
      totalCostCents += Math.round((baseQtyMilli * product.cost_cents) / 1000);

      preparedLines.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        unitName,
        qtyMilli: reqItem.qtyMilli,
        conversionFactorMilli,
        baseQtyMilli,
        unitPriceCents,
        unitCostCents: product.cost_cents,
        lineDiscountCents,
        lineTotalCents,
      });
    }

    const totalCents = Math.max(0, subtotalCents - orderDiscountCents);
    const cashCents = Math.max(0, Math.round(input.cashPaidCents ?? 0));
    const zaadCents = Math.max(0, Math.round(input.zaadPaidCents ?? 0));
    const creditCents = Math.max(0, Math.round(input.creditCents ?? 0));

    if (cashCents + zaadCents + creditCents !== totalCents) {
      throw new Error(`Payment breakdown (${cashCents + zaadCents + creditCents}) must equal sale total (${totalCents}).`);
    }

    if (creditCents > 0) {
      if (!input.customerId) {
        throw new Error('Customer account is required for credit sales.');
      }
      const customer = db.prepare(`
        SELECT id, name, credit_limit_cents, payment_terms_days, is_active
        FROM customers WHERE id = ? AND company_id = ?
      `).get(input.customerId, COMPANY_ID) as {
        id: string;
        name: string;
        credit_limit_cents: number;
        payment_terms_days: number;
        is_active: number;
      } | undefined;

      if (!customer || customer.is_active !== 1) {
        throw new Error('Customer account not found or inactive.');
      }
      const outstanding = getCustomerOutstandingCents(db, customer.id);
      if (!canChargeCredit(customer.credit_limit_cents, outstanding, creditCents)) {
        throw new Error(`Credit limit exceeded for ${customer.name}. Available credit is $${((customer.credit_limit_cents - outstanding) / 100).toFixed(2)}.`);
      }
    }

    const saleId = newId();
    const saleNumber = nextSequenceNumber(db, 'sales', 'sale_number', sess.branch_id === 'branch-km4' ? 'POS-KM4' : 'POS-BAK');
    const paidCents = cashCents + zaadCents;

    db.prepare(`
      INSERT INTO sales (
        id, company_id, sale_number, channel, branch_id, stock_location_id,
        pos_session_id, terminal_id, cashier_id, customer_id,
        subtotal_cents, discount_cents, total_cents, paid_cents, credit_cents, status, created_at
      ) VALUES (?, ?, ?, 'POS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?)
    `).run(
      saleId,
      COMPANY_ID,
      saleNumber,
      sess.branch_id,
      sess.stock_location_id,
      sess.id,
      sess.terminal_id,
      actor.id,
      input.customerId || null,
      subtotalCents,
      orderDiscountCents,
      totalCents,
      paidCents,
      creditCents,
      now,
    );

    for (const line of preparedLines) {
      db.prepare(`
        INSERT INTO sale_items (
          id, sale_id, product_id, sku, product_name, unit_name,
          qty_milli, conversion_factor_milli, base_qty_milli,
          unit_price_cents, unit_cost_cents, discount_cents, line_total_cents
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId(),
        saleId,
        line.productId,
        line.sku,
        line.name,
        line.unitName,
        line.qtyMilli,
        line.conversionFactorMilli,
        line.baseQtyMilli,
        line.unitPriceCents,
        line.unitCostCents,
        line.lineDiscountCents,
        line.lineTotalCents,
      );

      db.prepare(`
        UPDATE stock_balances
        SET quantity_on_hand_milli = quantity_on_hand_milli - ?, updated_at = ?
        WHERE company_id = ? AND product_id = ? AND location_id = ?
      `).run(line.baseQtyMilli, now, COMPANY_ID, line.productId, sess.stock_location_id);

      db.prepare(`
        INSERT INTO stock_movements (
          id, company_id, product_id, location_id, movement_type,
          qty_delta_milli, reserved_delta_milli, unit_cost_cents,
          reference_type, reference_id, reason, actor_id, created_at
        ) VALUES (?, ?, ?, ?, 'POS_SALE', ?, 0, ?, 'SALE', ?, ?, ?, ?)
      `).run(
        newId(),
        COMPANY_ID,
        line.productId,
        sess.stock_location_id,
        -line.baseQtyMilli,
        line.unitCostCents,
        saleId,
        `POS Sale ${saleNumber}`,
        actor.id,
        now,
      );
    }

    if (cashCents > 0) {
      const pId = newId();
      db.prepare(`
        INSERT INTO payments (id, company_id, payment_ref, channel, method, amount_cents, currency, status, sale_id, customer_id, provider_settled, created_at, verified_at)
        VALUES (?, ?, ?, 'POS', 'CASH', ?, 'USD', 'succeeded', ?, ?, 1, ?, ?)
      `).run(pId, COMPANY_ID, `CASH-${saleNumber}`, cashCents, saleId, input.customerId || null, now, now);
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_id, method, amount_cents, reference, created_at) VALUES (?, ?, ?, 'CASH', ?, 'Cash Counter', ?)`).run(newId(), saleId, pId, cashCents, now);
      db.prepare(`UPDATE pos_sessions SET expected_cash_cents = expected_cash_cents + ? WHERE id = ?`).run(cashCents, sess.id);
    }

    if (zaadCents > 0) {
      const pId = newId();
      const ref = input.zaadReference?.trim() || `ZAAD-POS-${saleNumber}`;
      db.prepare(`
        INSERT INTO payments (id, company_id, payment_ref, channel, method, amount_cents, currency, status, provider_tx_id, sale_id, customer_id, provider_settled, created_at, verified_at)
        VALUES (?, ?, ?, 'POS', 'ZAAD', ?, 'USD', 'succeeded', ?, ?, ?, 1, ?, ?)
      `).run(pId, COMPANY_ID, ref, zaadCents, ref, saleId, input.customerId || null, now, now);
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_id, method, amount_cents, reference, created_at) VALUES (?, ?, ?, 'ZAAD', ?, ?, ?)`).run(newId(), saleId, pId, zaadCents, ref, now);
    }

    if (creditCents > 0 && input.customerId) {
      const cust = db.prepare(`SELECT payment_terms_days FROM customers WHERE id = ?`).get(input.customerId) as { payment_terms_days: number };
      const dueDate = new Date(Date.now() + (cust?.payment_terms_days || 30) * 86400_000).toISOString();
      db.prepare(`INSERT INTO sale_payments (id, sale_id, payment_id, method, amount_cents, reference, created_at) VALUES (?, ?, NULL, 'CREDIT', ?, 'Account Receivable', ?)`).run(newId(), saleId, creditCents, now);
      db.prepare(`
        INSERT INTO customer_ledger_entries (
          id, company_id, customer_id, entry_type, reference_type, reference_id,
          invoice_number, debit_cents, credit_cents, due_date, notes, actor_id, created_at
        ) VALUES (?, ?, ?, 'INVOICE', 'SALE', ?, ?, ?, 0, ?, 'POS Credit Sale', ?, ?)
      `).run(newId(), COMPANY_ID, input.customerId, saleId, saleNumber, creditCents, dueDate, actor.id, now);
    }

    // Balanced Double-Entry Accounting Journal
    const journalLines: Array<{ accountId: string; debitCents: number; creditCents: number; memo: string }> = [];
    if (cashCents > 0) journalLines.push({ accountId: 'acc-1000', debitCents: cashCents, creditCents: 0, memo: `POS Cash — ${saleNumber}` });
    if (zaadCents > 0) journalLines.push({ accountId: 'acc-1010', debitCents: zaadCents, creditCents: 0, memo: `POS ZAAD — ${saleNumber}` });
    if (creditCents > 0) journalLines.push({ accountId: 'acc-1100', debitCents: creditCents, creditCents: 0, memo: `POS Receivable — ${saleNumber}` });
    if (totalCents > 0) journalLines.push({ accountId: 'acc-4000', debitCents: 0, creditCents: totalCents, memo: `POS Sales Revenue — ${saleNumber}` });
    if (totalCostCents > 0) {
      journalLines.push({ accountId: 'acc-5000', debitCents: totalCostCents, creditCents: 0, memo: `POS COGS — ${saleNumber}` });
      journalLines.push({ accountId: 'acc-1200', debitCents: 0, creditCents: totalCostCents, memo: `POS Inventory Relief — ${saleNumber}` });
    }
    if (journalLines.length >= 2) {
      postBalancedJournal(db, {
        sourceType: 'POS_SALE',
        sourceId: saleId,
        description: `POS Sale ${saleNumber}`,
        postedBy: actor.id,
        lines: journalLines,
      });
    }

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'POS_SALE_POSTED',
      recordType: 'sale',
      recordId: saleId,
      afterObj: { saleNumber, totalCents, cashCents, zaadCents, creditCents },
    });

    db.exec('COMMIT;');
    return getSaleReceipt(db, saleId);
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function getSaleReceipt(db: DatabaseSync, saleId: string) {
  const sale = db.prepare(`
    SELECT s.*, b.name as branch_name, b.address as branch_address, b.phone as branch_phone,
           u.full_name as cashier_name, c.name as customer_name, c.phone as customer_phone,
           t.code as terminal_code
    FROM sales s
    LEFT JOIN branches b ON b.id = s.branch_id
    LEFT JOIN users u ON u.id = s.cashier_id
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN pos_terminals t ON t.id = s.terminal_id
    WHERE s.id = ? AND s.company_id = ?
  `).get(saleId, COMPANY_ID) as Record<string, unknown> | undefined;
  if (!sale) throw new Error('Sale not found.');
  const items = db.prepare(`SELECT * FROM sale_items WHERE sale_id = ?`).all(saleId);
  const payments = db.prepare(`SELECT * FROM sale_payments WHERE sale_id = ?`).all(saleId);
  return { ...sale, items, payments };
}

export function processPosReturn(
  db: DatabaseSync,
  actor: AuthUserDTO,
  input: {
    saleId: string;
    disposition: 'restock' | 'damaged';
    refundMethod: 'CASH' | 'ZAAD' | 'CREDIT_NOTE';
    reason: string;
    items: Array<{ productId: string; qtyMilli: number }>;
  },
) {
  if (!input.items || input.items.length === 0) throw new Error('Return items required.');
  if (!input.reason.trim()) throw new Error('Return reason is required.');

  db.exec('BEGIN IMMEDIATE;');
  try {
    const sale = db.prepare(`SELECT * FROM sales WHERE id = ? AND company_id = ?`).get(input.saleId, COMPANY_ID) as {
      id: string;
      sale_number: string;
      branch_id: string;
      stock_location_id: string;
      pos_session_id: string;
      customer_id: string | null;
      credit_cents: number;
    } | undefined;
    if (!sale) throw new Error('Original sale not found.');
    ensureStaffBranchAccess(actor, sale.branch_id);

    const now = new Date().toISOString();
    const targetLocationId = input.disposition === 'restock' ? sale.stock_location_id : LOC_DAMAGED_ID;
    let totalRefundCents = 0;
    let totalCostRestoredCents = 0;

    const prepared: Array<{
      productId: string;
      qtyMilli: number;
      baseQtyMilli: number;
      unitPriceCents: number;
      unitCostCents: number;
      lineTotalCents: number;
    }> = [];

    for (const reqItem of input.items) {
      if (reqItem.qtyMilli <= 0) throw new Error('Return quantity must be positive.');
      const saleItem = db.prepare(`
        SELECT * FROM sale_items WHERE sale_id = ? AND product_id = ?
      `).get(sale.id, reqItem.productId) as {
        qty_milli: number;
        conversion_factor_milli: number;
        unit_price_cents: number;
        unit_cost_cents: number;
      } | undefined;
      if (!saleItem) throw new Error(`Product ${reqItem.productId} was not on sale ${sale.sale_number}.`);

      const prevReturned = db.prepare(`
        SELECT COALESCE(SUM(ri.qty_milli), 0) as ret_qty
        FROM return_items ri
        JOIN returns r ON r.id = ri.return_id
        WHERE r.sale_id = ? AND ri.product_id = ?
      `).get(sale.id, reqItem.productId) as { ret_qty: number };

      if ((prevReturned?.ret_qty ?? 0) + reqItem.qtyMilli > saleItem.qty_milli) {
        throw new Error('Return quantity exceeds original sold quantity.');
      }

      const baseQtyMilli = calculateBaseQtyMilli(reqItem.qtyMilli, saleItem.conversion_factor_milli);
      const lineTotalCents = calculateLineTotalCents(reqItem.qtyMilli, saleItem.unit_price_cents, 0);
      totalRefundCents += lineTotalCents;
      totalCostRestoredCents += Math.round((baseQtyMilli * saleItem.unit_cost_cents) / 1000);

      prepared.push({
        productId: reqItem.productId,
        qtyMilli: reqItem.qtyMilli,
        baseQtyMilli,
        unitPriceCents: saleItem.unit_price_cents,
        unitCostCents: saleItem.unit_cost_cents,
        lineTotalCents,
      });
    }

    const returnId = newId();
    const returnNumber = nextSequenceNumber(db, 'returns', 'return_number', 'RET-2026');
    db.prepare(`
      INSERT INTO returns (
        id, company_id, return_number, channel, sale_id, branch_id, location_id,
        disposition, reason, total_refund_cents, refund_method, actor_id, created_at
      ) VALUES (?, ?, ?, 'POS', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      returnId,
      COMPANY_ID,
      returnNumber,
      sale.id,
      sale.branch_id,
      targetLocationId,
      input.disposition,
      input.reason.trim(),
      totalRefundCents,
      input.refundMethod,
      actor.id,
      now,
    );

    for (const item of prepared) {
      db.prepare(`
        INSERT INTO return_items (id, return_id, product_id, qty_milli, base_qty_milli, unit_price_cents, unit_cost_cents, line_total_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(newId(), returnId, item.productId, item.qtyMilli, item.baseQtyMilli, item.unitPriceCents, item.unitCostCents, item.lineTotalCents);

      db.prepare(`
        UPDATE stock_balances
        SET quantity_on_hand_milli = quantity_on_hand_milli + ?, updated_at = ?
        WHERE company_id = ? AND product_id = ? AND location_id = ?
      `).run(item.baseQtyMilli, now, COMPANY_ID, item.productId, targetLocationId);

      db.prepare(`
        INSERT INTO stock_movements (
          id, company_id, product_id, location_id, movement_type,
          qty_delta_milli, reserved_delta_milli, unit_cost_cents,
          reference_type, reference_id, reason, actor_id, created_at
        ) VALUES (?, ?, ?, ?, 'CUSTOMER_RETURN', ?, 0, ?, 'RETURN', ?, ?, ?, ?)
      `).run(
        newId(),
        COMPANY_ID,
        item.productId,
        targetLocationId,
        item.baseQtyMilli,
        item.unitCostCents,
        returnId,
        `${input.disposition === 'restock' ? 'Restocked' : 'Damaged'}: ${input.reason}`,
        actor.id,
        now,
      );
    }

    db.prepare(`
      INSERT INTO refunds (id, company_id, refund_number, return_id, method, amount_cents, reason, status, actor_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)
    `).run(newId(), COMPANY_ID, nextSequenceNumber(db, 'refunds', 'refund_number', 'REF-2026'), returnId, input.refundMethod, totalRefundCents, input.reason.trim(), actor.id, now);

    if (input.refundMethod === 'CREDIT_NOTE' && sale.customer_id) {
      db.prepare(`
        INSERT INTO customer_ledger_entries (
          id, company_id, customer_id, entry_type, reference_type, reference_id,
          invoice_number, debit_cents, credit_cents, notes, actor_id, created_at
        ) VALUES (?, ?, ?, 'CREDIT_NOTE', 'RETURN', ?, ?, 0, ?, ?, ?, ?)
      `).run(newId(), COMPANY_ID, sale.customer_id, returnId, returnNumber, totalRefundCents, input.reason.trim(), actor.id, now);
    } else if (input.refundMethod === 'CASH') {
      const openSess = db.prepare(`SELECT id FROM pos_sessions WHERE id = ? AND status = 'open'`).get(sale.pos_session_id) as { id: string } | undefined;
      if (openSess) {
        db.prepare(`UPDATE pos_sessions SET expected_cash_cents = MAX(0, expected_cash_cents - ?) WHERE id = ?`).run(totalRefundCents, openSess.id);
      }
    }

    db.prepare(`UPDATE sales SET status = 'partially_returned' WHERE id = ?`).run(sale.id);

    const creditAccount =
      input.refundMethod === 'CASH' ? 'acc-1000' : input.refundMethod === 'ZAAD' ? 'acc-1010' : 'acc-1100';
    const jLines = [
      { accountId: 'acc-4100', debitCents: totalRefundCents, creditCents: 0, memo: `Sales Return ${returnNumber}` },
      { accountId: creditAccount, debitCents: 0, creditCents: totalRefundCents, memo: `Refund (${input.refundMethod})` },
    ];
    if (input.disposition === 'restock' && totalCostRestoredCents > 0) {
      jLines.push(
        { accountId: 'acc-1200', debitCents: totalCostRestoredCents, creditCents: 0, memo: `Restocked Inventory — ${returnNumber}` },
        { accountId: 'acc-5000', debitCents: 0, creditCents: totalCostRestoredCents, memo: `COGS Reversal — ${returnNumber}` },
      );
    }
    postBalancedJournal(db, {
      sourceType: 'POS_RETURN',
      sourceId: returnId,
      description: `POS Return ${returnNumber} against ${sale.sale_number}`,
      postedBy: actor.id,
      lines: jLines,
    });

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'POS_RETURN_POSTED',
      recordType: 'return',
      recordId: returnId,
      afterObj: { returnNumber, saleNumber: sale.sale_number, totalRefundCents, disposition: input.disposition },
    });

    db.exec('COMMIT;');
    return { returnId, returnNumber, totalRefundCents };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function receiveGoodsReceipt(
  db: DatabaseSync,
  actor: AuthUserDTO,
  input: {
    poId: string;
    locationId: string;
    notes?: string;
    items: Array<{ poItemId: string; receivedQtyMilli: number }>;
  },
) {
  if (!input.items || input.items.length === 0) throw new Error('Receipt items required.');

  db.exec('BEGIN IMMEDIATE;');
  try {
    const po = db.prepare(`SELECT * FROM purchase_orders WHERE id = ? AND company_id = ?`).get(input.poId, COMPANY_ID) as {
      id: string;
      po_number: string;
      status: string;
      supplier_id: string;
    } | undefined;
    if (!po) throw new Error('Purchase order not found.');
    if (po.status !== 'approved' && po.status !== 'partially_received') {
      throw new Error('Only approved or partially received POs can receive goods.');
    }

    const receiptId = newId();
    const receiptNumber = nextSequenceNumber(db, 'goods_receipts', 'receipt_number', 'GRN-2026');
    const now = new Date().toISOString();
    let totalReceiptCents = 0;

    const linesToInsert: Array<{
      poItemId: string;
      productId: string;
      receivedQtyMilli: number;
      unitCostCents: number;
    }> = [];

    for (const rItem of input.items) {
      if (rItem.receivedQtyMilli <= 0) continue;
      const poItem = db.prepare(`SELECT * FROM purchase_order_items WHERE id = ? AND po_id = ?`).get(rItem.poItemId, po.id) as {
        id: string;
        product_id: string;
        ordered_qty_milli: number;
        received_qty_milli: number;
        unit_cost_cents: number;
      } | undefined;
      if (!poItem) throw new Error(`PO item ${rItem.poItemId} not found.`);
      if (poItem.received_qty_milli + rItem.receivedQtyMilli > poItem.ordered_qty_milli) {
        throw new Error('Cannot receive more than ordered quantity.');
      }

      const lineValueCents = Math.round((rItem.receivedQtyMilli * poItem.unit_cost_cents) / 1000);
      totalReceiptCents += lineValueCents;
      linesToInsert.push({
        poItemId: poItem.id,
        productId: poItem.product_id,
        receivedQtyMilli: rItem.receivedQtyMilli,
        unitCostCents: poItem.unit_cost_cents,
      });
    }

    if (linesToInsert.length === 0) throw new Error('Enter at least one positive received quantity.');

    db.prepare(`
      INSERT INTO goods_receipts (id, company_id, receipt_number, po_id, location_id, total_cents, received_by, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receiptId, COMPANY_ID, receiptNumber, po.id, input.locationId, totalReceiptCents, actor.id, input.notes?.trim() || '', now);

    for (const line of linesToInsert) {
      db.prepare(`
        INSERT INTO goods_receipt_items (id, receipt_id, po_item_id, product_id, received_qty_milli, unit_cost_cents)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(newId(), receiptId, line.poItemId, line.productId, line.receivedQtyMilli, line.unitCostCents);

      db.prepare(`
        UPDATE purchase_order_items
        SET received_qty_milli = received_qty_milli + ?
        WHERE id = ?
      `).run(line.receivedQtyMilli, line.poItemId);

      // Update weighted average cost on product
      const currentTotalStock = db.prepare(`
        SELECT COALESCE(SUM(quantity_on_hand_milli), 0) as total_qty
        FROM stock_balances WHERE company_id = ? AND product_id = ?
      `).get(COMPANY_ID, line.productId) as { total_qty: number };
      const prod = db.prepare(`SELECT cost_cents FROM products WHERE id = ?`).get(line.productId) as { cost_cents: number };
      const newAvgCost = calculateWeightedAverageCostCents(
        currentTotalStock.total_qty,
        prod.cost_cents,
        line.receivedQtyMilli,
        line.unitCostCents,
      );
      db.prepare(`UPDATE products SET cost_cents = ? WHERE id = ?`).run(newAvgCost, line.productId);

      // Increase stock_balance at destination location
      db.prepare(`
        INSERT INTO stock_balances (id, company_id, product_id, location_id, quantity_on_hand_milli, quantity_reserved_milli, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
          quantity_on_hand_milli = quantity_on_hand_milli + excluded.quantity_on_hand_milli,
          updated_at = excluded.updated_at
      `).run(newId(), COMPANY_ID, line.productId, input.locationId, line.receivedQtyMilli, now);

      db.prepare(`
        INSERT INTO stock_movements (
          id, company_id, product_id, location_id, movement_type,
          qty_delta_milli, reserved_delta_milli, unit_cost_cents,
          reference_type, reference_id, reason, actor_id, created_at
        ) VALUES (?, ?, ?, ?, 'PURCHASE_RECEIPT', ?, 0, ?, 'GOODS_RECEIPT', ?, ?, ?, ?)
      `).run(newId(), COMPANY_ID, line.productId, input.locationId, line.receivedQtyMilli, line.unitCostCents, receiptId, `Goods Receipt ${receiptNumber} (${po.po_number})`, actor.id, now);
    }

    // Update PO status
    const remaining = db.prepare(`
      SELECT COUNT(*) as cnt FROM purchase_order_items WHERE po_id = ? AND received_qty_milli < ordered_qty_milli
    `).get(po.id) as { cnt: number };
    const newPoStatus = remaining.cnt === 0 ? 'received' : 'partially_received';
    db.prepare(`UPDATE purchase_orders SET status = ? WHERE id = ?`).run(newPoStatus, po.id);

    postBalancedJournal(db, {
      sourceType: 'GOODS_RECEIPT',
      sourceId: receiptId,
      description: `Goods Receipt ${receiptNumber} for ${po.po_number}`,
      postedBy: actor.id,
      lines: [
        { accountId: 'acc-1200', debitCents: totalReceiptCents, creditCents: 0, memo: `Inventory Received — ${receiptNumber}` },
        { accountId: 'acc-2000', debitCents: 0, creditCents: totalReceiptCents, memo: `Accounts Payable — ${po.po_number}` },
      ],
    });

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'GOODS_RECEIPT_POSTED',
      recordType: 'goods_receipt',
      recordId: receiptId,
      afterObj: { receiptNumber, poNumber: po.po_number, totalReceiptCents, newPoStatus },
    });

    db.exec('COMMIT;');
    return { receiptId, receiptNumber, totalReceiptCents, poStatus: newPoStatus };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function createTransfer(
  db: DatabaseSync,
  actor: AuthUserDTO,
  input: {
    sourceLocationId: string;
    destinationLocationId: string;
    notes?: string;
    items: Array<{ productId: string; qtyMilli: number }>;
  },
) {
  if (input.sourceLocationId === input.destinationLocationId) {
    throw new Error('Source and destination locations must be different.');
  }
  if (!input.items || input.items.length === 0) throw new Error('Transfer items required.');

  db.exec('BEGIN IMMEDIATE;');
  try {
    const transferId = newId();
    const transferNumber = nextSequenceNumber(db, 'stock_transfers', 'transfer_number', 'TRF-2026');
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO stock_transfers (
        id, company_id, transfer_number, source_location_id, destination_location_id,
        transit_location_id, status, notes, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
    `).run(transferId, COMPANY_ID, transferNumber, input.sourceLocationId, input.destinationLocationId, LOC_TRANSIT_ID, input.notes?.trim() || '', actor.id, now);

    for (const item of input.items) {
      if (item.qtyMilli <= 0) throw new Error('Transfer quantity must be positive.');
      db.prepare(`INSERT INTO stock_transfer_items (id, transfer_id, product_id, qty_milli) VALUES (?, ?, ?, ?)`).run(
        newId(),
        transferId,
        item.productId,
        item.qtyMilli,
      );
    }

    db.exec('COMMIT;');
    return { transferId, transferNumber, status: 'draft' };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function transitionTransfer(
  db: DatabaseSync,
  actor: AuthUserDTO,
  transferId: string,
  targetStatus: 'dispatched' | 'received' | 'cancelled',
) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const trf = db.prepare(`SELECT * FROM stock_transfers WHERE id = ? AND company_id = ?`).get(transferId, COMPANY_ID) as {
      id: string;
      transfer_number: string;
      source_location_id: string;
      destination_location_id: string;
      transit_location_id: string;
      status: 'draft' | 'dispatched' | 'received' | 'cancelled';
    } | undefined;
    if (!trf) throw new Error('Transfer not found.');
    if (!canTransitionTransfer(trf.status, targetStatus)) {
      throw new Error(`Invalid transfer transition: ${trf.status} -> ${targetStatus}`);
    }

    const items = db.prepare(`SELECT product_id, qty_milli FROM stock_transfer_items WHERE transfer_id = ?`).all(trf.id) as Array<{
      product_id: string;
      qty_milli: number;
    }>;
    const now = new Date().toISOString();

    if (targetStatus === 'dispatched') {
      for (const item of items) {
        const bal = db.prepare(`SELECT quantity_on_hand_milli, quantity_reserved_milli FROM stock_balances WHERE company_id = ? AND product_id = ? AND location_id = ?`).get(COMPANY_ID, item.product_id, trf.source_location_id) as { quantity_on_hand_milli: number; quantity_reserved_milli: number } | undefined;
        if (!bal || !canFulfillQty(bal.quantity_on_hand_milli, bal.quantity_reserved_milli, item.qty_milli, false)) {
          throw new Error('Insufficient available stock at source location for transfer dispatch.');
        }
        db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli - ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.source_location_id);
        db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli + ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.transit_location_id);

        db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'TRANSFER_OUT', ?, 0, 0, 'TRANSFER', ?, ?, ?, ?)`).run(newId(), COMPANY_ID, item.product_id, trf.source_location_id, -item.qty_milli, trf.id, `Dispatched ${trf.transfer_number}`, actor.id, now);
        db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'TRANSFER_IN', ?, 0, 0, 'TRANSFER', ?, ?, ?, ?)`).run(newId(), COMPANY_ID, item.product_id, trf.transit_location_id, item.qty_milli, trf.id, `In transit ${trf.transfer_number}`, actor.id, now);
      }
      db.prepare(`UPDATE stock_transfers SET status = 'dispatched', dispatched_by = ?, dispatched_at = ? WHERE id = ?`).run(actor.id, now, trf.id);
    } else if (targetStatus === 'received') {
      for (const item of items) {
        const transitBal = db.prepare(`SELECT quantity_on_hand_milli FROM stock_balances WHERE company_id = ? AND product_id = ? AND location_id = ?`).get(COMPANY_ID, item.product_id, trf.transit_location_id) as { quantity_on_hand_milli: number };
        if (!transitBal || transitBal.quantity_on_hand_milli < item.qty_milli) {
          throw new Error('Transit stock conservation mismatch.');
        }
        db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli - ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.transit_location_id);
        db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli + ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.destination_location_id);

        db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'TRANSFER_OUT', ?, 0, 0, 'TRANSFER', ?, ?, ?, ?)`).run(newId(), COMPANY_ID, item.product_id, trf.transit_location_id, -item.qty_milli, trf.id, `Cleared transit ${trf.transfer_number}`, actor.id, now);
        db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'TRANSFER_IN', ?, 0, 0, 'TRANSFER', ?, ?, ?, ?)`).run(newId(), COMPANY_ID, item.product_id, trf.destination_location_id, item.qty_milli, trf.id, `Received ${trf.transfer_number}`, actor.id, now);
      }
      db.prepare(`UPDATE stock_transfers SET status = 'received', received_by = ?, received_at = ? WHERE id = ?`).run(actor.id, now, trf.id);
    } else if (targetStatus === 'cancelled') {
      if (trf.status === 'dispatched') {
        for (const item of items) {
          db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli - ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.transit_location_id);
          db.prepare(`UPDATE stock_balances SET quantity_on_hand_milli = quantity_on_hand_milli + ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.qty_milli, now, COMPANY_ID, item.product_id, trf.source_location_id);
          db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'TRANSFER_IN', ?, 0, 0, 'TRANSFER', ?, ?, ?, ?)`).run(newId(), COMPANY_ID, item.product_id, trf.source_location_id, item.qty_milli, trf.id, `Cancelled transfer return ${trf.transfer_number}`, actor.id, now);
        }
      }
      db.prepare(`UPDATE stock_transfers SET status = 'cancelled' WHERE id = ?`).run(trf.id);
    }

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: `TRANSFER_${targetStatus.toUpperCase()}`,
      recordType: 'stock_transfer',
      recordId: trf.id,
      afterObj: { transferNumber: trf.transfer_number, status: targetStatus },
    });

    db.exec('COMMIT;');
    return { transferId: trf.id, status: targetStatus };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function postStockAdjustment(
  db: DatabaseSync,
  actor: AuthUserDTO,
  input: {
    productId: string;
    locationId: string;
    countedQtyMilli: number;
    reason: string;
  },
) {
  if (!input.reason.trim()) throw new Error('Adjustment reason is required.');
  if (input.countedQtyMilli < 0) throw new Error('Counted quantity cannot be negative.');

  db.exec('BEGIN IMMEDIATE;');
  try {
    const company = db.prepare(`SELECT allow_negative_stock FROM companies WHERE id = ?`).get(COMPANY_ID) as { allow_negative_stock: number };
    const bal = db.prepare(`SELECT quantity_on_hand_milli, quantity_reserved_milli FROM stock_balances WHERE company_id = ? AND product_id = ? AND location_id = ?`).get(COMPANY_ID, input.productId, input.locationId) as {
      quantity_on_hand_milli: number;
      quantity_reserved_milli: number;
    } | undefined;
    const systemQtyMilli = bal?.quantity_on_hand_milli ?? 0;
    const reservedMilli = bal?.quantity_reserved_milli ?? 0;

    if (input.countedQtyMilli < reservedMilli && company.allow_negative_stock === 0) {
      throw new Error('Counted quantity cannot fall below active reserved stock.');
    }

    const deltaMilli = input.countedQtyMilli - systemQtyMilli;
    const prod = db.prepare(`SELECT cost_cents, name FROM products WHERE id = ?`).get(input.productId) as { cost_cents: number; name: string };
    const now = new Date().toISOString();
    const adjId = newId();

    db.prepare(`
      INSERT INTO stock_adjustments (id, company_id, product_id, location_id, system_qty_milli, counted_qty_milli, qty_delta_milli, reason, actor_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(adjId, COMPANY_ID, input.productId, input.locationId, systemQtyMilli, input.countedQtyMilli, deltaMilli, input.reason.trim(), actor.id, now);

    db.prepare(`
      INSERT INTO stock_balances (id, company_id, product_id, location_id, quantity_on_hand_milli, quantity_reserved_milli, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
        quantity_on_hand_milli = excluded.quantity_on_hand_milli,
        updated_at = excluded.updated_at
    `).run(newId(), COMPANY_ID, input.productId, input.locationId, input.countedQtyMilli, now);

    if (deltaMilli !== 0) {
      db.prepare(`
        INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at)
        VALUES (?, ?, ?, ?, 'ADJUSTMENT', ?, 0, ?, 'ADJUSTMENT', ?, ?, ?, ?)
      `).run(newId(), COMPANY_ID, input.productId, input.locationId, deltaMilli, prod.cost_cents, adjId, input.reason.trim(), actor.id, now);

      const valCents = Math.round((Math.abs(deltaMilli) * prod.cost_cents) / 1000);
      if (valCents > 0) {
        const lines =
          deltaMilli > 0
            ? [
                { accountId: 'acc-1200', debitCents: valCents, creditCents: 0, memo: `Stock count gain — ${prod.name}` },
                { accountId: 'acc-6100', debitCents: 0, creditCents: valCents, memo: `Adjustment gain: ${input.reason}` },
              ]
            : [
                { accountId: 'acc-6100', debitCents: valCents, creditCents: 0, memo: `Stock shrinkage — ${prod.name}` },
                { accountId: 'acc-1200', debitCents: 0, creditCents: valCents, memo: `Adjustment loss: ${input.reason}` },
              ];
        postBalancedJournal(db, {
          sourceType: 'STOCK_ADJUSTMENT',
          sourceId: adjId,
          description: `Stock adjustment: ${prod.name} (${input.reason})`,
          postedBy: actor.id,
          lines,
        });
      }
    }

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'STOCK_ADJUSTED',
      recordType: 'stock_adjustment',
      recordId: adjId,
      beforeObj: { quantityOnHandMilli: systemQtyMilli },
      afterObj: { quantityOnHandMilli: input.countedQtyMilli, deltaMilli, reason: input.reason },
    });

    db.exec('COMMIT;');
    return { adjustmentId: adjId, deltaMilli };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function recordCustomerPayment(
  db: DatabaseSync,
  actor: AuthUserDTO,
  input: {
    customerId: string;
    method: 'CASH' | 'ZAAD';
    amountCents: number;
    reference?: string;
    allocateToSaleId?: string;
  },
) {
  if (input.amountCents <= 0) throw new Error('Payment amount must be positive.');
  db.exec('BEGIN IMMEDIATE;');
  try {
    const cust = db.prepare(`SELECT id, name FROM customers WHERE id = ? AND company_id = ?`).get(input.customerId, COMPANY_ID) as { id: string; name: string } | undefined;
    if (!cust) throw new Error('Customer not found.');

    const now = new Date().toISOString();
    const payId = newId();
    const payRef = input.reference?.trim() || `AR-${Date.now()}`;
    const ledgerId = newId();

    db.prepare(`
      INSERT INTO payments (id, company_id, payment_ref, channel, method, amount_cents, currency, status, provider_tx_id, customer_id, provider_settled, created_at, verified_at)
      VALUES (?, ?, ?, 'RECEIVABLE', ?, ?, 'USD', 'succeeded', ?, ?, 1, ?, ?)
    `).run(payId, COMPANY_ID, payRef, input.method, input.amountCents, input.method === 'ZAAD' ? payRef : null, cust.id, now, now);

    db.prepare(`
      INSERT INTO customer_ledger_entries (
        id, company_id, customer_id, entry_type, reference_type, reference_id,
        invoice_number, debit_cents, credit_cents, notes, actor_id, created_at
      ) VALUES (?, ?, ?, 'PAYMENT', 'PAYMENT', ?, ?, 0, ?, ?, ?, ?)
    `).run(ledgerId, COMPANY_ID, cust.id, payId, payRef, input.amountCents, `Customer payment (${input.method})`, actor.id, now);

    if (input.allocateToSaleId) {
      db.prepare(`
        INSERT INTO payment_allocations (id, company_id, customer_id, ledger_payment_id, invoice_sale_id, amount_cents, actor_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(newId(), COMPANY_ID, cust.id, ledgerId, input.allocateToSaleId, input.amountCents, actor.id, now);
    }

    const debitAcc = input.method === 'CASH' ? 'acc-1000' : 'acc-1010';
    postBalancedJournal(db, {
      sourceType: 'RECEIVABLE_PAYMENT',
      sourceId: payId,
      description: `Receivable payment from ${cust.name} (${payRef})`,
      postedBy: actor.id,
      lines: [
        { accountId: debitAcc, debitCents: input.amountCents, creditCents: 0, memo: `${input.method} collected` },
        { accountId: 'acc-1100', debitCents: 0, creditCents: input.amountCents, memo: `AR settled — ${cust.name}` },
      ],
    });

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'CUSTOMER_PAYMENT_RECORDED',
      recordType: 'customer_ledger',
      recordId: ledgerId,
      afterObj: { customerId: cust.id, amountCents: input.amountCents, method: input.method },
    });

    db.exec('COMMIT;');
    return { ledgerId, paymentId: payId, outstandingBalanceCents: getCustomerOutstandingCents(db, cust.id) };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function transitionExpense(
  db: DatabaseSync,
  actor: AuthUserDTO,
  expenseId: string,
  targetStatus: ExpenseStatus,
) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const exp = db.prepare(`SELECT * FROM expenses WHERE id = ? AND company_id = ?`).get(expenseId, COMPANY_ID) as {
      id: string;
      expense_number: string;
      status: ExpenseStatus;
      amount_cents: number;
      vendor_name: string;
      payment_method: 'CASH' | 'ZAAD';
    } | undefined;
    if (!exp) throw new Error('Expense not found.');
    if (!canTransitionExpense(exp.status, targetStatus)) {
      throw new Error(`Invalid expense transition: ${exp.status} -> ${targetStatus}`);
    }

    const company = db.prepare(`SELECT expense_approval_threshold_cents FROM companies WHERE id = ?`).get(COMPANY_ID) as {
      expense_approval_threshold_cents: number;
    };

    if (targetStatus === 'approved') {
      if (!actor.permissions.includes('finance.expenses.approve')) {
        throw new Error('Missing permission to approve expenses.');
      }
      if (exp.amount_cents > company.expense_approval_threshold_cents && actor.role !== 'owner') {
        throw new Error('Expenses above threshold require Owner approval.');
      }
      db.prepare(`UPDATE expenses SET status = 'approved', approved_by = ? WHERE id = ?`).run(actor.id, exp.id);
    } else if (targetStatus === 'posted') {
      if (!actor.permissions.includes('accounting.journals.post')) {
        throw new Error('Missing permission to post expense journal.');
      }
      db.prepare(`UPDATE expenses SET status = 'posted', posted_by = ? WHERE id = ?`).run(actor.id, exp.id);
      const creditAcc = exp.payment_method === 'CASH' ? 'acc-1000' : 'acc-1010';
      postBalancedJournal(db, {
        sourceType: 'EXPENSE',
        sourceId: exp.id,
        description: `Expense ${exp.expense_number} — ${exp.vendor_name}`,
        postedBy: actor.id,
        lines: [
          { accountId: 'acc-6000', debitCents: exp.amount_cents, creditCents: 0, memo: exp.vendor_name },
          { accountId: creditAcc, debitCents: 0, creditCents: exp.amount_cents, memo: `Paid via ${exp.payment_method}` },
        ],
      });
    } else {
      db.prepare(`UPDATE expenses SET status = ? WHERE id = ?`).run(targetStatus, exp.id);
    }

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: `EXPENSE_${targetStatus.toUpperCase()}`,
      recordType: 'expense',
      recordId: exp.id,
      beforeObj: { status: exp.status },
      afterObj: { status: targetStatus },
    });

    db.exec('COMMIT;');
    return { expenseId: exp.id, status: targetStatus };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function getDashboardAndReports(db: DatabaseSync, actor: AuthUserDTO, branchFilter?: string) {
  // Scope to assigned branch if Branch Manager / Cashier
  const effectiveBranch =
    actor.role === 'branch_manager' || actor.role === 'cashier'
      ? actor.branchIds[0]
      : branchFilter && branchFilter !== 'all'
        ? branchFilter
        : undefined;

  const salesSummary = db.prepare(`
    SELECT
      COUNT(*) as orderCount,
      COALESCE(SUM(subtotal_cents), 0) as grossSalesCents,
      COALESCE(SUM(discount_cents), 0) as discountsCents,
      COALESCE(SUM(total_cents), 0) as netSalesCents
    FROM sales
    WHERE company_id = ? ${effectiveBranch ? 'AND branch_id = ?' : ''}
  `).get(...(effectiveBranch ? [COMPANY_ID, effectiveBranch] : [COMPANY_ID])) as {
    orderCount: number;
    grossSalesCents: number;
    discountsCents: number;
    netSalesCents: number;
  };

  const returnsTotal = db.prepare(`
    SELECT COALESCE(SUM(total_refund_cents), 0) as totalReturnsCents
    FROM returns
    WHERE company_id = ? ${effectiveBranch ? 'AND branch_id = ?' : ''}
  `).get(...(effectiveBranch ? [COMPANY_ID, effectiveBranch] : [COMPANY_ID])) as { totalReturnsCents: number };

  const cogsRow = db.prepare(`
    SELECT COALESCE(SUM(ROUND(si.base_qty_milli * si.unit_cost_cents / 1000.0)), 0) as totalCogsCents
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE s.company_id = ? ${effectiveBranch ? 'AND s.branch_id = ?' : ''}
  `).get(...(effectiveBranch ? [COMPANY_ID, effectiveBranch] : [COMPANY_ID])) as { totalCogsCents: number };

  const receivablesRow = db.prepare(`
    SELECT COALESCE(SUM(debit_cents), 0) - COALESCE(SUM(credit_cents), 0) as totalReceivablesCents
    FROM customer_ledger_entries WHERE company_id = ?
  `).get(COMPANY_ID) as { totalReceivablesCents: number };

  const payablesRow = db.prepare(`
    SELECT COALESCE(SUM(jl.credit_cents), 0) - COALESCE(SUM(jl.debit_cents), 0) as totalPayablesCents
    FROM journal_lines jl
    JOIN accounts a ON a.id = jl.account_id
    WHERE a.code = '2000' AND a.company_id = ?
  `).get(COMPANY_ID) as { totalPayablesCents: number };

  const expensesRow = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) as totalExpensesCents
    FROM expenses WHERE company_id = ? AND status = 'posted' ${effectiveBranch ? 'AND branch_id = ?' : ''}
  `).get(...(effectiveBranch ? [COMPANY_ID, effectiveBranch] : [COMPANY_ID])) as { totalExpensesCents: number };

  const lowStockRows = db.prepare(`
    SELECT p.id, p.sku, p.name, p.reorder_level_milli, sl.name as location_name, sl.id as location_id,
           sb.quantity_on_hand_milli, sb.quantity_reserved_milli,
           (sb.quantity_on_hand_milli - sb.quantity_reserved_milli) as available_milli
    FROM stock_balances sb
    JOIN products p ON p.id = sb.product_id
    JOIN stock_locations sl ON sl.id = sb.location_id
    WHERE sb.company_id = ?
      AND sl.location_type IN ('central_warehouse', 'branch_stock')
      AND (sb.quantity_on_hand_milli - sb.quantity_reserved_milli) <= p.reorder_level_milli
    ORDER BY available_milli ASC
  `).all(COMPANY_ID);

  const onlineQueueCounts = db.prepare(`
    SELECT status, COUNT(*) as count FROM online_orders WHERE company_id = ? GROUP BY status
  `).all(COMPANY_ID);

  // Sales by product
  const salesByProduct = db.prepare(`
    SELECT si.product_id, si.sku, si.product_name,
           SUM(si.base_qty_milli) as base_qty_milli,
           SUM(si.line_total_cents) as revenue_cents,
           SUM(ROUND(si.base_qty_milli * si.unit_cost_cents / 1000.0)) as cogs_cents
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE s.company_id = ? ${effectiveBranch ? 'AND s.branch_id = ?' : ''}
    GROUP BY si.product_id, si.sku, si.product_name
    ORDER BY revenue_cents DESC
  `).all(...(effectiveBranch ? [COMPANY_ID, effectiveBranch] : [COMPANY_ID]));

  // Inventory valuation by location
  const inventoryValuation = db.prepare(`
    SELECT sl.id as location_id, sl.name as location_name, sl.location_type,
           p.id as product_id, p.sku, p.name as product_name, p.base_unit, p.cost_cents,
           sb.quantity_on_hand_milli, sb.quantity_reserved_milli,
           (sb.quantity_on_hand_milli - sb.quantity_reserved_milli) as available_milli,
           ROUND(sb.quantity_on_hand_milli * p.cost_cents / 1000.0) as value_cents
    FROM stock_balances sb
    JOIN products p ON p.id = sb.product_id
    JOIN stock_locations sl ON sl.id = sb.location_id
    WHERE sb.company_id = ? AND sl.location_type != 'transit'
    ORDER BY sl.name ASC, p.name ASC
  `).all(COMPANY_ID);

  // Receivables Aging
  const openInvoices = db.prepare(`
    SELECT c.id as customer_id, c.name as customer_name, c.credit_limit_cents,
           cle.invoice_number, cle.debit_cents, cle.due_date, cle.created_at
    FROM customer_ledger_entries cle
    JOIN customers c ON c.id = cle.customer_id
    WHERE cle.company_id = ? AND cle.entry_type = 'INVOICE'
    ORDER BY cle.created_at ASC
  `).all(COMPANY_ID) as Array<{
    customer_id: string;
    customer_name: string;
    credit_limit_cents: number;
    invoice_number: string;
    debit_cents: number;
    due_date: string;
    created_at: string;
  }>;

  const aging = openInvoices.map((inv) => {
    const dueMs = new Date(inv.due_date || inv.created_at).getTime();
    const daysPastDue = Math.floor((Date.now() - dueMs) / 86400_000);
    return {
      ...inv,
      outstandingCents: getCustomerOutstandingCents(db, inv.customer_id),
      daysPastDue: Math.max(0, daysPastDue),
      bucket: computeAgingBucket(daysPastDue),
    };
  });

  // Trial Balance from posted journals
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

  const netRevenueCents = salesSummary.netSalesCents - returnsTotal.totalReturnsCents;
  const grossProfitCents = netRevenueCents - cogsRow.totalCogsCents;
  const netProfitCents = grossProfitCents - expensesRow.totalExpensesCents;

  return {
    kpis: {
      orderCount: salesSummary.orderCount,
      grossSalesCents: salesSummary.grossSalesCents,
      discountsCents: salesSummary.discountsCents,
      returnsCents: returnsTotal.totalReturnsCents,
      netSalesCents: netRevenueCents,
      cogsCents: cogsRow.totalCogsCents,
      grossProfitCents,
      expensesCents: expensesRow.totalExpensesCents,
      netProfitCents,
      receivablesCents: Math.max(0, receivablesRow.totalReceivablesCents),
      payablesCents: Math.max(0, payablesRow.totalPayablesCents),
      lowStockCount: lowStockRows.length,
    },
    lowStockRows,
    onlineQueueCounts,
    salesByProduct,
    inventoryValuation,
    aging,
    trialBalance,
  };
}
