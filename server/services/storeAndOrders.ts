import type { DatabaseSync } from 'node:sqlite';
import type {
  AuthUserDTO,
  OnlineOrderStatus,
  PublicOrderDTO,
  PublicProductDTO,
  ZaadPaymentStatus,
} from '../../src/domain/types.ts';
import {
  calculateBaseQtyMilli,
  calculateLineTotalCents,
  canFulfillQty,
  canTransitionOnlineOrder,
} from '../../src/domain/rules.ts';
import {
  COMPANY_ID,
  LOC_BR1_ID,
  LOC_BR2_ID,
  LOC_CENTRAL_ID,
  LOC_ONLINE_ID,
  newId,
} from '../db.ts';
import {
  nextSequenceNumber,
  postBalancedJournal,
  writeAuditLog,
  writeOutboxEvent,
} from './accountingAndAudit.ts';
import { getZaadConfig, signZaadPayload, verifyZaadSignature } from '../zaadAdapter.ts';

export function listPublicCategories(db: DatabaseSync) {
  return db.prepare(`
    SELECT id, name, slug, sort_order as sortOrder
    FROM categories
    WHERE company_id = ?
    ORDER BY sort_order ASC, name ASC
  `).all(COMPANY_ID) as Array<{ id: string; name: string; slug: string; sortOrder: number }>;
}

export function listPublicProducts(
  db: DatabaseSync,
  filters: { categorySlug?: string; search?: string; sort?: string },
): PublicProductDTO[] {
  const rows = db.prepare(`
    SELECT p.id, p.sku, p.barcode, p.name, p.description, p.category_id, c.name as category_name,
           c.slug as category_slug, p.base_unit, p.sale_price_cents, p.image_url,
           COALESCE((
             SELECT SUM(sb.quantity_on_hand_milli - sb.quantity_reserved_milli)
             FROM stock_balances sb
             JOIN stock_locations sl ON sl.id = sb.location_id
             WHERE sb.product_id = p.id
               AND sb.company_id = p.company_id
               AND sl.location_type IN ('central_warehouse', 'branch_stock', 'online_fulfillment')
           ), 0) as total_available_milli
    FROM products p
    JOIN categories c ON c.id = p.category_id
    WHERE p.company_id = ? AND p.is_published = 1 AND p.is_active = 1
  `).all(COMPANY_ID) as Array<{
    id: string;
    sku: string;
    barcode: string | null;
    name: string;
    description: string;
    category_id: string;
    category_name: string;
    category_slug: string;
    base_unit: string;
    sale_price_cents: number;
    image_url: string | null;
    total_available_milli: number;
  }>;

  let filtered = rows;
  if (filters.categorySlug && filters.categorySlug !== 'all') {
    filtered = filtered.filter((r) => r.category_slug === filters.categorySlug || r.category_id === filters.categorySlug);
  }
  if (filters.search?.trim()) {
    const q = filters.search.trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.sku.toLowerCase().includes(q) ||
        r.category_name.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q),
    );
  }

  if (filters.sort === 'price_asc') {
    filtered.sort((a, b) => a.sale_price_cents - b.sale_price_cents);
  } else if (filters.sort === 'price_desc') {
    filtered.sort((a, b) => b.sale_price_cents - a.sale_price_cents);
  } else {
    filtered.sort((a, b) => a.name.localeCompare(b.name));
  }

  const unitRows = db.prepare(`
    SELECT id, product_id, unit_name, conversion_factor_milli, sale_price_cents
    FROM product_units
  `).all() as Array<{
    id: string;
    product_id: string;
    unit_name: string;
    conversion_factor_milli: number;
    sale_price_cents: number;
  }>;

  const unitsByProduct = new Map<string, PublicProductDTO['alternateUnits']>();
  for (const u of unitRows) {
    const arr = unitsByProduct.get(u.product_id) ?? [];
    arr.push({
      id: u.id,
      unitName: u.unit_name,
      conversionFactorMilli: u.conversion_factor_milli,
      salePriceCents: u.sale_price_cents,
    });
    unitsByProduct.set(u.product_id, arr);
  }

  // Strict Public DTO allow-list: NO cost, NO margin, NO supplier, NO location IDs, NO exact quantities!
  return filtered.map((r) => ({
    id: r.id,
    sku: r.sku,
    barcode: r.barcode,
    name: r.name,
    description: r.description,
    categoryId: r.category_id,
    categoryName: r.category_name,
    baseUnit: r.base_unit,
    salePriceCents: r.sale_price_cents,
    imageUrl: r.image_url,
    inStock: r.total_available_milli >= 1000,
    alternateUnits: unitsByProduct.get(r.id) ?? [],
  }));
}

export function getPublicProduct(db: DatabaseSync, idOrSku: string): PublicProductDTO | null {
  const all = listPublicProducts(db, {});
  return all.find((p) => p.id === idOrSku || p.sku.toLowerCase() === idOrSku.toLowerCase()) ?? null;
}

function toPublicOrderDTO(db: DatabaseSync, orderId: string): PublicOrderDTO {
  const ord = db.prepare(`
    SELECT o.id, o.order_number, o.status, o.customer_name, o.customer_phone,
           o.delivery_address, o.notes, o.subtotal_cents, o.delivery_fee_cents,
           o.total_cents, o.payment_ref, o.created_at,
           p.status as payment_status, p.provider_tx_id
    FROM online_orders o
    LEFT JOIN payments p ON p.online_order_id = o.id
    WHERE o.id = ? AND o.company_id = ?
  `).get(orderId, COMPANY_ID) as {
    id: string;
    order_number: string;
    status: OnlineOrderStatus;
    customer_name: string;
    customer_phone: string;
    delivery_address: string;
    notes: string | null;
    subtotal_cents: number;
    delivery_fee_cents: number;
    total_cents: number;
    payment_ref: string;
    created_at: string;
    payment_status: ZaadPaymentStatus | null;
    provider_tx_id: string | null;
  } | undefined;

  if (!ord) {
    throw new Error('Order not found');
  }

  const items = db.prepare(`
    SELECT product_id, sku, product_name, unit_name, qty_milli, unit_price_cents, line_total_cents
    FROM online_order_items
    WHERE order_id = ?
  `).all(ord.id) as Array<{
    product_id: string;
    sku: string;
    product_name: string;
    unit_name: string;
    qty_milli: number;
    unit_price_cents: number;
    line_total_cents: number;
  }>;

  const history = db.prepare(`
    SELECT previous_status, new_status, reason, created_at
    FROM order_status_history
    WHERE order_id = ?
    ORDER BY created_at ASC
  `).all(ord.id) as Array<{
    previous_status: string | null;
    new_status: string;
    reason: string | null;
    created_at: string;
  }>;

  // Strict Public DTO: NEVER includes branch_id, fulfillment_location_id, or unit_cost_cents!
  return {
    orderNumber: ord.order_number,
    status: ord.status,
    customerName: ord.customer_name,
    customerPhone: ord.customer_phone,
    deliveryAddress: ord.delivery_address,
    notes: ord.notes,
    subtotalCents: ord.subtotal_cents,
    deliveryFeeCents: ord.delivery_fee_cents,
    totalCents: ord.total_cents,
    paymentMethod: 'ZAAD',
    paymentRef: ord.payment_ref,
    paymentStatus: ord.payment_status ?? 'pending',
    providerTxId: ord.provider_tx_id,
    items: items.map((i) => ({
      productId: i.product_id,
      sku: i.sku,
      productName: i.product_name,
      unitName: i.unit_name,
      qtyMilli: i.qty_milli,
      unitPriceCents: i.unit_price_cents,
      lineTotalCents: i.line_total_cents,
    })),
    statusHistory: history.map((h) => ({
      previousStatus: h.previous_status,
      newStatus: h.new_status,
      reason: h.reason,
      createdAt: h.created_at,
    })),
    createdAt: ord.created_at,
  };
}

export interface CheckoutInput {
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  notes?: string;
  idempotencyKey?: string;
  items: Array<{
    productId: string;
    unitName?: string;
    qtyMilli: number;
  }>;
}

export function createOnlineCheckout(
  db: DatabaseSync,
  input: CheckoutInput,
  authUser?: AuthUserDTO | null,
): { order: PublicOrderDTO; zaadInitiation: { mode: 'live' | 'sandbox'; merchantId: string; paymentRef: string; amountCents: number; sandboxSignature?: string } } {
  if (!input.items || input.items.length === 0) {
    throw new Error('Cart cannot be empty.');
  }

  if (input.idempotencyKey) {
    const existing = db.prepare(`SELECT response_json FROM idempotency_keys WHERE scope = 'online_checkout' AND key = ?`).get(input.idempotencyKey) as { response_json: string } | undefined;
    if (existing) {
      return JSON.parse(existing.response_json);
    }
  }

  const company = db.prepare(`SELECT delivery_fee_cents, free_delivery_threshold_cents FROM companies WHERE id = ?`).get(COMPANY_ID) as {
    delivery_fee_cents: number;
    free_delivery_threshold_cents: number;
  };

  let orderId = '';
  let paymentRef = '';
  let totalCents = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    orderId = newId();
    const orderNumber = nextSequenceNumber(db, 'online_orders', 'order_number', 'DM-2026');
    paymentRef = `ZAAD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    const now = new Date().toISOString();

    let subtotalCents = 0;
    const preparedItems: Array<{
      productId: string;
      sku: string;
      name: string;
      unitName: string;
      qtyMilli: number;
      conversionFactorMilli: number;
      baseQtyMilli: number;
      unitPriceCents: number;
      unitCostCents: number;
      lineTotalCents: number;
    }> = [];

    for (const reqItem of input.items) {
      if (reqItem.qtyMilli <= 0) {
        throw new Error('Quantity must be greater than zero.');
      }
      const product = db.prepare(`
        SELECT id, sku, name, base_unit, sale_price_cents, cost_cents, is_published, is_active
        FROM products
        WHERE id = ? AND company_id = ?
      `).get(reqItem.productId, COMPANY_ID) as {
        id: string;
        sku: string;
        name: string;
        base_unit: string;
        sale_price_cents: number;
        cost_cents: number;
        is_published: number;
        is_active: number;
      } | undefined;

      if (!product || product.is_published !== 1 || product.is_active !== 1) {
        throw new Error(`Product ${reqItem.productId} is unavailable.`);
      }

      let unitName = product.base_unit;
      let conversionFactorMilli = 1000;
      let unitPriceCents = product.sale_price_cents;

      if (reqItem.unitName && reqItem.unitName !== product.base_unit) {
        const alt = db.prepare(`
          SELECT unit_name, conversion_factor_milli, sale_price_cents
          FROM product_units
          WHERE product_id = ? AND unit_name = ?
        `).get(product.id, reqItem.unitName) as {
          unit_name: string;
          conversion_factor_milli: number;
          sale_price_cents: number;
        } | undefined;
        if (!alt) {
          throw new Error(`Invalid unit "${reqItem.unitName}" for ${product.name}.`);
        }
        unitName = alt.unit_name;
        conversionFactorMilli = alt.conversion_factor_milli;
        unitPriceCents = alt.sale_price_cents;
      }

      const baseQtyMilli = calculateBaseQtyMilli(reqItem.qtyMilli, conversionFactorMilli);
      // Verify aggregate stock availability across fulfillable locations before taking order
      const availRow = db.prepare(`
        SELECT COALESCE(SUM(sb.quantity_on_hand_milli - sb.quantity_reserved_milli), 0) as avail
        FROM stock_balances sb
        JOIN stock_locations sl ON sl.id = sb.location_id
        WHERE sb.company_id = ? AND sb.product_id = ? AND sl.location_type IN ('central_warehouse', 'branch_stock', 'online_fulfillment')
      `).get(COMPANY_ID, product.id) as { avail: number };

      if ((availRow?.avail ?? 0) < baseQtyMilli) {
        throw new Error(`Insufficient stock available for ${product.name}.`);
      }

      const lineTotalCents = calculateLineTotalCents(reqItem.qtyMilli, unitPriceCents, 0);
      subtotalCents += lineTotalCents;

      preparedItems.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        unitName,
        qtyMilli: reqItem.qtyMilli,
        conversionFactorMilli,
        baseQtyMilli,
        unitPriceCents,
        unitCostCents: product.cost_cents,
        lineTotalCents,
      });
    }

    const deliveryFeeCents =
      subtotalCents >= company.free_delivery_threshold_cents ? 0 : company.delivery_fee_cents;
    totalCents = subtotalCents + deliveryFeeCents;

    // Online orders NEVER have branch_id or pos_session_id (Appendix A invariant)
    db.prepare(`
      INSERT INTO online_orders (
        id, company_id, order_number, customer_id, customer_name, customer_phone,
        delivery_address, notes, branch_id, pos_session_id, fulfillment_location_id,
        status, subtotal_cents, delivery_fee_cents, total_cents, payment_ref, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'pending_payment', ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      COMPANY_ID,
      orderNumber,
      authUser?.customerId ?? null,
      input.customerName.trim(),
      input.customerPhone.trim(),
      input.deliveryAddress.trim(),
      input.notes?.trim() || null,
      subtotalCents,
      deliveryFeeCents,
      totalCents,
      paymentRef,
      now,
      now,
    );

    const insertItem = db.prepare(`
      INSERT INTO online_order_items (
        id, order_id, product_id, sku, product_name, unit_name,
        qty_milli, conversion_factor_milli, base_qty_milli,
        unit_price_cents, unit_cost_cents, line_total_cents
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of preparedItems) {
      insertItem.run(
        newId(),
        orderId,
        item.productId,
        item.sku,
        item.name,
        item.unitName,
        item.qtyMilli,
        item.conversionFactorMilli,
        item.baseQtyMilli,
        item.unitPriceCents,
        item.unitCostCents,
        item.lineTotalCents,
      );
    }

    db.prepare(`
      INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at)
      VALUES (?, ?, NULL, 'pending_payment', ?, ?, 'Online checkout submitted', ?)
    `).run(newId(), orderId, authUser?.id ?? null, authUser?.fullName ?? input.customerName.trim(), now);

    db.prepare(`
      INSERT INTO payments (id, company_id, payment_ref, channel, method, amount_cents, currency, status, online_order_id, customer_id, created_at)
      VALUES (?, ?, ?, 'ONLINE', 'ZAAD', ?, 'USD', 'pending', ?, ?, ?)
    `).run(newId(), COMPANY_ID, paymentRef, totalCents, orderId, authUser?.customerId ?? null, now);

    writeOutboxEvent(db, {
      eventType: 'ONLINE_ORDER_CREATED',
      aggregateType: 'online_order',
      aggregateId: orderId,
      payload: { orderNumber, paymentRef, totalCents },
    });

    const dto = toPublicOrderDTO(db, orderId);
    const zaadCfg = getZaadConfig();
    const callbackBody = JSON.stringify({
      paymentRef,
      providerTxId: `ZAAD-TX-${paymentRef.slice(-6)}`,
      status: 'succeeded',
      amountCents: totalCents,
    });
    const result = {
      order: dto,
      zaadInitiation: {
        mode: zaadCfg.mode,
        merchantId: zaadCfg.merchantId,
        paymentRef,
        amountCents: totalCents,
        ...(zaadCfg.mode === 'sandbox' ? { sandboxSignature: signZaadPayload(callbackBody) } : {}),
      },
    };

    if (input.idempotencyKey) {
      db.prepare(`
        INSERT INTO idempotency_keys (id, scope, key, response_json, created_at)
        VALUES (?, 'online_checkout', ?, ?, ?)
      `).run(newId(), input.idempotencyKey, JSON.stringify(result), now);
    }

    db.exec('COMMIT;');
    return result;
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

function selectInternalFulfillmentLocation(
  db: DatabaseSync,
  items: Array<{ product_id: string; base_qty_milli: number }>,
): string | null {
  const priority = [LOC_CENTRAL_ID, LOC_ONLINE_ID, LOC_BR1_ID, LOC_BR2_ID];
  for (const locId of priority) {
    let allFit = true;
    for (const item of items) {
      const bal = db.prepare(`
        SELECT quantity_on_hand_milli, quantity_reserved_milli
        FROM stock_balances
        WHERE company_id = ? AND product_id = ? AND location_id = ?
      `).get(COMPANY_ID, item.product_id, locId) as { quantity_on_hand_milli: number; quantity_reserved_milli: number } | undefined;
      if (!bal || !canFulfillQty(bal.quantity_on_hand_milli, bal.quantity_reserved_milli, item.base_qty_milli, false)) {
        allFit = false;
        break;
      }
    }
    if (allFit) return locId;
  }
  return null;
}

export function processZaadCallback(
  db: DatabaseSync,
  rawBody: string,
  payload: {
    paymentRef: string;
    providerTxId: string;
    status: 'succeeded' | 'failed' | 'cancelled';
    amountCents: number;
  },
  signatureHeader: string | undefined,
): { order: PublicOrderDTO; deduplicated: boolean } {
  if (!verifyZaadSignature(rawBody, signatureHeader)) {
    throw new Error('Invalid ZAAD provider callback signature.');
  }

  const idemKey = `${payload.paymentRef}:${payload.providerTxId}`;
  const seen = db.prepare(`SELECT response_json FROM idempotency_keys WHERE scope = 'zaad_callback' AND key = ?`).get(idemKey) as { response_json: string } | undefined;
  if (seen) {
    const parsed = JSON.parse(seen.response_json) as { orderId: string };
    return { order: toPublicOrderDTO(db, parsed.orderId), deduplicated: true };
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    const payment = db.prepare(`
      SELECT id, online_order_id, amount_cents, status, provider_tx_id
      FROM payments
      WHERE payment_ref = ? AND company_id = ?
    `).get(payload.paymentRef, COMPANY_ID) as {
      id: string;
      online_order_id: string | null;
      amount_cents: number;
      status: ZaadPaymentStatus;
      provider_tx_id: string | null;
    } | undefined;

    if (!payment || !payment.online_order_id) {
      throw new Error('Payment reference not found.');
    }

    if (payment.status === 'succeeded') {
      const dto = toPublicOrderDTO(db, payment.online_order_id);
      db.exec('COMMIT;');
      return { order: dto, deduplicated: true };
    }

    if (payment.amount_cents !== payload.amountCents) {
      throw new Error('Callback amount mismatch.');
    }

    const order = db.prepare(`SELECT * FROM online_orders WHERE id = ?`).get(payment.online_order_id) as {
      id: string;
      order_number: string;
      status: OnlineOrderStatus;
    };

    const now = new Date().toISOString();

    if (payload.status !== 'succeeded') {
      db.prepare(`
        UPDATE payments SET status = ?, provider_tx_id = ?, verified_at = ? WHERE id = ?
      `).run(payload.status, payload.providerTxId, now, payment.id);

      const newOrderStatus: OnlineOrderStatus = payload.status === 'cancelled' ? 'cancelled' : 'pending_payment';
      if (newOrderStatus !== order.status) {
        db.prepare(`UPDATE online_orders SET status = ?, updated_at = ? WHERE id = ?`).run(newOrderStatus, now, order.id);
        db.prepare(`
          INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at)
          VALUES (?, ?, ?, ?, NULL, 'ZAAD Provider', ?, ?)
        `).run(newId(), order.id, order.status, newOrderStatus, `ZAAD payment ${payload.status}`, now);
      }
      db.prepare(`INSERT INTO idempotency_keys (id, scope, key, response_json, created_at) VALUES (?, 'zaad_callback', ?, ?, ?)`).run(
        newId(),
        idemKey,
        JSON.stringify({ orderId: order.id }),
        now,
      );
      const dto = toPublicOrderDTO(db, order.id);
      db.exec('COMMIT;');
      return { order: dto, deduplicated: false };
    }

    // Verified success: lock & reserve stock from internal fulfillment location
    const items = db.prepare(`
      SELECT product_id, base_qty_milli, unit_cost_cents
      FROM online_order_items
      WHERE order_id = ?
    `).all(order.id) as Array<{ product_id: string; base_qty_milli: number; unit_cost_cents: number }>;

    const chosenLocId = selectInternalFulfillmentLocation(db, items);
    db.prepare(`
      UPDATE payments SET status = 'succeeded', provider_tx_id = ?, provider_settled = 1, verified_at = ?
      WHERE id = ?
    `).run(payload.providerTxId, now, payment.id);

    if (!chosenLocId) {
      // Stock ran out concurrently before callback completed -> move to needs_review without overselling!
      db.prepare(`
        UPDATE online_orders SET status = 'needs_review', updated_at = ? WHERE id = ?
      `).run(now, order.id);
      db.prepare(`
        INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at)
        VALUES (?, ?, ?, 'needs_review', NULL, 'Inventory Guard', 'Payment verified but insufficient stock at any single fulfillment hub — requires ERP review', ?)
      `).run(newId(), order.id, order.status, now);
    } else {
      for (const item of items) {
        db.prepare(`
          UPDATE stock_balances
          SET quantity_reserved_milli = quantity_reserved_milli + ?, updated_at = ?
          WHERE company_id = ? AND product_id = ? AND location_id = ?
        `).run(item.base_qty_milli, now, COMPANY_ID, item.product_id, chosenLocId);

        db.prepare(`
          INSERT INTO stock_reservations (id, company_id, order_id, product_id, location_id, qty_base_milli, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
        `).run(newId(), COMPANY_ID, order.id, item.product_id, chosenLocId, item.base_qty_milli, now);

        db.prepare(`
          INSERT INTO stock_movements (
            id, company_id, product_id, location_id, movement_type,
            qty_delta_milli, reserved_delta_milli, unit_cost_cents,
            reference_type, reference_id, reason, actor_id, created_at
          ) VALUES (?, ?, ?, ?, 'ONLINE_RESERVE', 0, ?, ?, 'ONLINE_ORDER', ?, 'ZAAD payment verified — stock reserved', NULL, ?)
        `).run(newId(), COMPANY_ID, item.product_id, chosenLocId, item.base_qty_milli, item.unit_cost_cents, order.id, now);
      }

      db.prepare(`
        UPDATE online_orders
        SET status = 'paid', fulfillment_location_id = ?, updated_at = ?
        WHERE id = ?
      `).run(chosenLocId, now, order.id);

      db.prepare(`
        INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at)
        VALUES (?, ?, ?, 'paid', NULL, 'ZAAD Callback Verified', ?, ?)
      `).run(newId(), order.id, order.status, `Verified tx ${payload.providerTxId}`, now);
    }

    writeOutboxEvent(db, {
      eventType: 'ZAAD_PAYMENT_VERIFIED',
      aggregateType: 'online_order',
      aggregateId: order.id,
      payload: { paymentRef: payload.paymentRef, providerTxId: payload.providerTxId },
    });

    db.prepare(`
      INSERT INTO idempotency_keys (id, scope, key, response_json, created_at)
      VALUES (?, 'zaad_callback', ?, ?, ?)
    `).run(newId(), idemKey, JSON.stringify({ orderId: order.id }), now);

    const dto = toPublicOrderDTO(db, order.id);
    db.exec('COMMIT;');
    return { order: dto, deduplicated: false };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export function getPublicOrderWithOwnership(
  db: DatabaseSync,
  orderNumber: string,
  phone: string | undefined,
  authUser?: AuthUserDTO | null,
): PublicOrderDTO {
  const ord = db.prepare(`
    SELECT id, customer_id, customer_phone
    FROM online_orders
    WHERE upper(order_number) = upper(?) AND company_id = ?
  `).get(orderNumber.trim(), COMPANY_ID) as { id: string; customer_id: string | null; customer_phone: string } | undefined;

  if (!ord) {
    throw new Error('Order not found.');
  }

  const isStaff = authUser && authUser.role !== 'customer' && authUser.permissions.includes('orders.online.view');
  const isOwnerCustomer = authUser?.customerId && ord.customer_id && authUser.customerId === ord.customer_id;
  const normalizePhone = (s: string) => s.replace(/\D/g, '');
  const phoneMatches = phone && normalizePhone(phone).length >= 6 && normalizePhone(ord.customer_phone).endsWith(normalizePhone(phone).slice(-6));

  if (!isStaff && !isOwnerCustomer && !phoneMatches) {
    throw new Error('Access denied: phone number or customer sign-in required to view this order.');
  }

  return toPublicOrderDTO(db, ord.id);
}

export function listMyOrders(db: DatabaseSync, customerId: string): PublicOrderDTO[] {
  const rows = db.prepare(`
    SELECT id FROM online_orders
    WHERE company_id = ? AND customer_id = ?
    ORDER BY created_at DESC
  `).all(COMPANY_ID, customerId) as Array<{ id: string }>;
  return rows.map((r) => toPublicOrderDTO(db, r.id));
}

export function listErpOnlineOrders(db: DatabaseSync) {
  const rows = db.prepare(`
    SELECT o.*, sl.name as fulfillment_location_name,
           p.status as payment_status, p.provider_tx_id
    FROM online_orders o
    LEFT JOIN stock_locations sl ON sl.id = o.fulfillment_location_id
    LEFT JOIN payments p ON p.online_order_id = o.id
    WHERE o.company_id = ?
    ORDER BY o.created_at DESC
  `).all(COMPANY_ID) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const items = db.prepare(`SELECT * FROM online_order_items WHERE order_id = ?`).all(r.id as string);
    const history = db.prepare(`SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC`).all(r.id as string);
    return { ...r, items, history };
  });
}

export function advanceOnlineOrderStatus(
  db: DatabaseSync,
  orderId: string,
  nextStatus: OnlineOrderStatus,
  actor: AuthUserDTO,
  reason?: string,
  fulfillmentLocationIdOverride?: string,
) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const order = db.prepare(`SELECT * FROM online_orders WHERE id = ? AND company_id = ?`).get(orderId, COMPANY_ID) as {
      id: string;
      order_number: string;
      status: OnlineOrderStatus;
      fulfillment_location_id: string | null;
      total_cents: number;
      subtotal_cents: number;
      payment_ref: string;
      customer_id: string | null;
    } | undefined;

    if (!order) throw new Error('Online order not found.');

    if (!canTransitionOnlineOrder(order.status, nextStatus)) {
      throw new Error(`Invalid order transition: ${order.status} -> ${nextStatus}`);
    }

    const now = new Date().toISOString();
    const items = db.prepare(`SELECT * FROM online_order_items WHERE order_id = ?`).all(order.id) as Array<{
      product_id: string;
      sku: string;
      product_name: string;
      unit_name: string;
      qty_milli: number;
      conversion_factor_milli: number;
      base_qty_milli: number;
      unit_price_cents: number;
      unit_cost_cents: number;
      line_total_cents: number;
    }>;

    // If transitioning from needs_review -> paid, assign fulfillment location & reserve
    if (order.status === 'needs_review' && nextStatus === 'paid') {
      const locId = fulfillmentLocationIdOverride || selectInternalFulfillmentLocation(db, items);
      if (!locId) throw new Error('No location has sufficient stock to reserve this order.');
      for (const item of items) {
        const bal = db.prepare(`SELECT quantity_on_hand_milli, quantity_reserved_milli FROM stock_balances WHERE company_id = ? AND product_id = ? AND location_id = ?`).get(COMPANY_ID, item.product_id, locId) as { quantity_on_hand_milli: number; quantity_reserved_milli: number };
        if (!bal || !canFulfillQty(bal.quantity_on_hand_milli, bal.quantity_reserved_milli, item.base_qty_milli, false)) {
          throw new Error(`Insufficient stock at selected location for ${item.product_name}.`);
        }
        db.prepare(`UPDATE stock_balances SET quantity_reserved_milli = quantity_reserved_milli + ?, updated_at = ? WHERE company_id = ? AND product_id = ? AND location_id = ?`).run(item.base_qty_milli, now, COMPANY_ID, item.product_id, locId);
        db.prepare(`INSERT INTO stock_reservations (id, company_id, order_id, product_id, location_id, qty_base_milli, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`).run(newId(), COMPANY_ID, order.id, item.product_id, locId, item.base_qty_milli, now);
        db.prepare(`INSERT INTO stock_movements (id, company_id, product_id, location_id, movement_type, qty_delta_milli, reserved_delta_milli, unit_cost_cents, reference_type, reference_id, reason, actor_id, created_at) VALUES (?, ?, ?, ?, 'ONLINE_RESERVE', 0, ?, ?, 'ONLINE_ORDER', ?, 'Manual review reservation', ?, ?)`).run(newId(), COMPANY_ID, item.product_id, locId, item.base_qty_milli, item.unit_cost_cents, order.id, actor.id, now);
      }
      db.prepare(`UPDATE online_orders SET fulfillment_location_id = ? WHERE id = ?`).run(locId, order.id);
    }

    if (nextStatus === 'fulfilled') {
      const reservations = db.prepare(`
        SELECT * FROM stock_reservations WHERE order_id = ? AND status = 'active'
      `).all(order.id) as Array<{
        id: string;
        product_id: string;
        location_id: string;
        qty_base_milli: number;
      }>;

      if (reservations.length === 0) {
        throw new Error('Cannot fulfill order without active stock reservations.');
      }

      let totalCogsCents = 0;
      for (const resv of reservations) {
        const prod = db.prepare(`SELECT cost_cents FROM products WHERE id = ?`).get(resv.product_id) as { cost_cents: number };
        const unitCost = prod?.cost_cents ?? 0;
        totalCogsCents += Math.round((resv.qty_base_milli * unitCost) / 1000);

        const upd = db.prepare(`
          UPDATE stock_balances
          SET quantity_on_hand_milli = quantity_on_hand_milli - ?,
              quantity_reserved_milli = quantity_reserved_milli - ?,
              updated_at = ?
          WHERE company_id = ? AND product_id = ? AND location_id = ?
            AND quantity_on_hand_milli >= ? AND quantity_reserved_milli >= ?
        `).run(
          resv.qty_base_milli,
          resv.qty_base_milli,
          now,
          COMPANY_ID,
          resv.product_id,
          resv.location_id,
          resv.qty_base_milli,
          resv.qty_base_milli,
        );
        if (upd.changes === 0) {
          throw new Error('Reservation consumption failed due to insufficient stock.');
        }

        const resUpd = db.prepare(`
          UPDATE stock_reservations SET status = 'consumed', resolved_at = ?
          WHERE id = ? AND status = 'active'
        `).run(now, resv.id);
        if (resUpd.changes === 0) {
          throw new Error('Reservation already consumed or released.');
        }

        db.prepare(`
          INSERT INTO stock_movements (
            id, company_id, product_id, location_id, movement_type,
            qty_delta_milli, reserved_delta_milli, unit_cost_cents,
            reference_type, reference_id, reason, actor_id, created_at
          ) VALUES (?, ?, ?, ?, 'ONLINE_FULFILL', ?, ?, ?, 'ONLINE_ORDER', ?, 'Online order fulfilled', ?, ?)
        `).run(newId(), COMPANY_ID, resv.product_id, resv.location_id, -resv.qty_base_milli, -resv.qty_base_milli, unitCost, order.id, actor.id, now);
      }

      // Create ONLINE Sale record (branch_id = NULL, pos_session_id = NULL!)
      const saleId = newId();
      const saleNum = nextSequenceNumber(db, 'sales', 'sale_number', 'ONL-2026');
      db.prepare(`
        INSERT INTO sales (
          id, company_id, sale_number, channel, branch_id, stock_location_id,
          pos_session_id, terminal_id, cashier_id, customer_id,
          subtotal_cents, discount_cents, total_cents, paid_cents, credit_cents, status, created_at
        ) VALUES (?, ?, ?, 'ONLINE', NULL, ?, NULL, NULL, NULL, ?, ?, 0, ?, ?, 0, 'posted', ?)
      `).run(
        saleId,
        COMPANY_ID,
        saleNum,
        order.fulfillment_location_id,
        order.customer_id,
        order.total_cents,
        order.total_cents,
        order.total_cents,
        now,
      );

      for (const item of items) {
        db.prepare(`
          INSERT INTO sale_items (
            id, sale_id, product_id, sku, product_name, unit_name,
            qty_milli, conversion_factor_milli, base_qty_milli,
            unit_price_cents, unit_cost_cents, discount_cents, line_total_cents
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `).run(
          newId(),
          saleId,
          item.product_id,
          item.sku,
          item.product_name,
          item.unit_name,
          item.qty_milli,
          item.conversion_factor_milli,
          item.base_qty_milli,
          item.unit_price_cents,
          item.unit_cost_cents,
          item.line_total_cents,
        );
      }

      // Post Balanced Accounting Journal (DR ZAAD Clearing -> CR Sales Revenue; DR COGS -> CR Inventory)
      const journalLines = [
        { accountId: 'acc-1010', debitCents: order.total_cents, creditCents: 0, memo: `ZAAD Clearing — ${order.order_number}` },
        { accountId: 'acc-4000', debitCents: 0, creditCents: order.total_cents, memo: `Online Revenue — ${order.order_number}` },
      ];
      if (totalCogsCents > 0) {
        journalLines.push(
          { accountId: 'acc-5000', debitCents: totalCogsCents, creditCents: 0, memo: `COGS — ${order.order_number}` },
          { accountId: 'acc-1200', debitCents: 0, creditCents: totalCogsCents, memo: `Inventory relief — ${order.order_number}` },
        );
      }
      postBalancedJournal(db, {
        sourceType: 'ONLINE_ORDER_FULFILL',
        sourceId: order.id,
        description: `Online Order Fulfilled (${order.order_number})`,
        postedBy: actor.id,
        lines: journalLines,
      });
    }

    if (nextStatus === 'cancelled') {
      // Release active reservations exactly once
      const activeReservations = db.prepare(`
        SELECT * FROM stock_reservations WHERE order_id = ? AND status = 'active'
      `).all(order.id) as Array<{
        id: string;
        product_id: string;
        location_id: string;
        qty_base_milli: number;
      }>;

      for (const resv of activeReservations) {
        const resUpd = db.prepare(`
          UPDATE stock_reservations SET status = 'released', resolved_at = ?
          WHERE id = ? AND status = 'active'
        `).run(now, resv.id);
        if (resUpd.changes > 0) {
          db.prepare(`
            UPDATE stock_balances
            SET quantity_reserved_milli = MAX(0, quantity_reserved_milli - ?), updated_at = ?
            WHERE company_id = ? AND product_id = ? AND location_id = ?
          `).run(resv.qty_base_milli, now, COMPANY_ID, resv.product_id, resv.location_id);

          db.prepare(`
            INSERT INTO stock_movements (
              id, company_id, product_id, location_id, movement_type,
              qty_delta_milli, reserved_delta_milli, unit_cost_cents,
              reference_type, reference_id, reason, actor_id, created_at
            ) VALUES (?, ?, ?, ?, 'ONLINE_RELEASE', 0, ?, 0, 'ONLINE_ORDER', ?, ?, ?, ?)
          `).run(newId(), COMPANY_ID, resv.product_id, resv.location_id, -resv.qty_base_milli, order.id, reason || 'Order cancelled', actor.id, now);
        }
      }

      // If payment was succeeded, record separate refund without deleting payment
      const payment = db.prepare(`SELECT id, amount_cents, status FROM payments WHERE online_order_id = ?`).get(order.id) as { id: string; amount_cents: number; status: string } | undefined;
      if (payment && payment.status === 'succeeded') {
        db.prepare(`
          INSERT INTO refunds (id, company_id, refund_number, payment_id, online_order_id, method, amount_cents, reason, status, actor_id, created_at)
          VALUES (?, ?, ?, ?, ?, 'ZAAD', ?, ?, 'completed', ?, ?)
        `).run(newId(), COMPANY_ID, nextSequenceNumber(db, 'refunds', 'refund_number', 'REF-2026'), payment.id, order.id, payment.amount_cents, reason || 'Order cancelled', actor.id, now);
      }
    }

    db.prepare(`UPDATE online_orders SET status = ?, updated_at = ? WHERE id = ?`).run(nextStatus, now, order.id);
    db.prepare(`
      INSERT INTO order_status_history (id, order_id, previous_status, new_status, actor_id, actor_name, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId(), order.id, order.status, nextStatus, actor.id, actor.fullName, reason || null, now);

    writeAuditLog(db, {
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'ONLINE_ORDER_STATUS_CHANGED',
      recordType: 'online_order',
      recordId: order.id,
      beforeObj: { status: order.status },
      afterObj: { status: nextStatus, reason },
    });

    db.exec('COMMIT;');
    return { ok: true, orderNumber: order.order_number, status: nextStatus };
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}
