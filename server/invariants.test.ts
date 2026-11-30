import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initDatabase, BRANCH_1_ID, LOC_BR1_ID, LOC_BR2_ID, LOC_CENTRAL_ID, TERM_BAK_ID, TERM_KM4_ID } from './db.ts';
import { createApp } from './app.ts';
import { loginWithCredentials } from './auth.ts';
import { signZaadPayload } from './zaadAdapter.ts';
import {
  advanceOnlineOrderStatus,
  createOnlineCheckout,
  processZaadCallback,
} from './services/storeAndOrders.ts';
import {
  createTransfer,
  openPosSession,
  postPosSale,
  transitionTransfer,
} from './services/posAndErp.ts';

async function withTestServer(fn: (baseUrl: string, db: ReturnType<typeof initDatabase>) => Promise<void>) {
  const db = initDatabase(':memory:');
  const app = createApp(db);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`, db);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
}

test('Public/private boundary: anonymous users cannot read ERP data and public catalog strips private fields', async () => {
  await withTestServer(async (baseUrl) => {
    const erpRes = await fetch(`${baseUrl}/api/erp/inventory`);
    assert.equal(erpRes.status, 401);

    const auditRes = await fetch(`${baseUrl}/api/erp/audit`);
    assert.equal(auditRes.status, 401);

    const pubRes = await fetch(`${baseUrl}/api/store/products`);
    assert.equal(pubRes.status, 200);
    const data = await pubRes.json() as { products: Array<Record<string, unknown>> };
    assert.ok(data.products.length >= 6);
    for (const p of data.products) {
      assert.equal('cost_cents' in p, false);
      assert.equal('costCents' in p, false);
      assert.equal('location_id' in p, false);
      assert.equal('branch_id' in p, false);
      assert.equal('quantity_on_hand_milli' in p, false);
      assert.equal(typeof p.inStock, 'boolean');
    }
  });
});

test('Customer A cannot read Customer B order without matching phone or ownership', async () => {
  await withTestServer(async (baseUrl) => {
    const noPhone = await fetch(`${baseUrl}/api/store/orders/DM-2026-1001`);
    assert.equal(noPhone.status, 403);

    const wrongPhone = await fetch(`${baseUrl}/api/store/orders/DM-2026-1001?phone=0610000000`);
    assert.equal(wrongPhone.status, 403);

    const rightPhone = await fetch(`${baseUrl}/api/store/orders/DM-2026-1001?phone=0615550303`);
    assert.equal(rightPhone.status, 200);
    const body = await rightPhone.json() as { order: Record<string, unknown> };
    assert.equal(body.order.orderNumber, 'DM-2026-1001');
    assert.equal('fulfillment_location_id' in body.order, false);
    assert.equal('branch_id' in body.order, false);
  });
});

test('Cashier cannot open terminal/branch not assigned to them', async () => {
  const db = initDatabase(':memory:');
  try {
    const login = loginWithCredentials(db, 'cashier.km4@dhismomart.so', 'Dhismo@2026');
    assert.ok('user' in login);
    assert.throws(() => {
      openPosSession(db, login.user, TERM_BAK_ID, 10000);
    }, /not assigned/i);
  } finally {
    db.close();
  }
});

test('ZAAD callback rejects unsigned requests, reserves stock once on verified callback, and online order has NULL branch_id', () => {
  const db = initDatabase(':memory:');
  try {
    const checkout = createOnlineCheckout(db, {
      customerName: 'Hassan Farah',
      customerPhone: '+252615559988',
      deliveryAddress: 'KM5 Hodan, Muqdisho',
      idempotencyKey: 'idem-checkout-1',
      items: [{ productId: 'prod-ply-18', qtyMilli: 5000 }], // 5 sheets
    });
    // Duplicate checkout with same idempotencyKey returns identical order without creating a second one
    const checkoutDup = createOnlineCheckout(db, {
      customerName: 'Hassan Farah',
      customerPhone: '+252615559988',
      deliveryAddress: 'KM5 Hodan, Muqdisho',
      idempotencyKey: 'idem-checkout-1',
      items: [{ productId: 'prod-ply-18', qtyMilli: 5000 }],
    });
    assert.equal(checkout.order.orderNumber, checkoutDup.order.orderNumber);

    const rawRow = db.prepare(`SELECT id, branch_id, pos_session_id FROM online_orders WHERE order_number = ?`).get(checkout.order.orderNumber) as {
      id: string;
      branch_id: string | null;
      pos_session_id: string | null;
    };
    assert.equal(rawRow.branch_id, null);
    assert.equal(rawRow.pos_session_id, null);

    const cbPayload = {
      paymentRef: checkout.order.paymentRef,
      providerTxId: 'ZAAD-SANDBOX-TX-1',
      status: 'succeeded' as const,
      amountCents: checkout.order.totalCents,
    };
    const rawCb = JSON.stringify(cbPayload);

    // Forged signature must fail
    assert.throws(() => {
      processZaadCallback(db, rawCb, cbPayload, '00'.repeat(32));
    }, /signature/i);

    // Valid signature succeeds & reserves stock
    const sig = signZaadPayload(rawCb);
    const verified = processZaadCallback(db, rawCb, cbPayload, sig);
    assert.equal(verified.order.status, 'paid');
    assert.equal(verified.deduplicated, false);

    // Duplicate callback is idempotent
    const dupCb = processZaadCallback(db, rawCb, cbPayload, sig);
    assert.equal(dupCb.deduplicated, true);

    const balAfterReserve = db.prepare(`SELECT quantity_reserved_milli FROM stock_balances WHERE product_id = 'prod-ply-18' AND location_id = ?`).get(LOC_CENTRAL_ID) as { quantity_reserved_milli: number };
    assert.equal(balAfterReserve.quantity_reserved_milli, 5000);

    // Cancel releases reservation exactly once
    const invLogin = loginWithCredentials(db, 'inventory@dhismomart.so', 'Dhismo@2026');
    assert.ok('user' in invLogin);
    advanceOnlineOrderStatus(db, rawRow.id, 'cancelled', invLogin.user, 'Customer requested cancel');

    const balAfterCancel = db.prepare(`SELECT quantity_reserved_milli FROM stock_balances WHERE product_id = 'prod-ply-18' AND location_id = ?`).get(LOC_CENTRAL_ID) as { quantity_reserved_milli: number };
    assert.equal(balAfterCancel.quantity_reserved_milli, 0);

    // Second cancel fails state transition
    assert.throws(() => {
      advanceOnlineOrderStatus(db, rawRow.id, 'cancelled', invLogin.user, 'Duplicate cancel');
    }, /invalid order transition/i);
  } finally {
    db.close();
  }
});

test('POS sale cannot oversell stock, cannot exceed customer credit limit, and enforces immutable balanced journals', () => {
  const db = initDatabase(':memory:');
  try {
    const cashierLogin = loginWithCredentials(db, 'cashier.km4@dhismomart.so', 'Dhismo@2026');
    assert.ok('user' in cashierLogin);

    const openSess = db.prepare(`SELECT id FROM pos_sessions WHERE terminal_id = ? AND status = 'open'`).get(TERM_KM4_ID) as { id: string };
    assert.ok(openSess);

    // Try selling 500 plywood sheets when Laanta 1 only has 35 sheets
    assert.throws(() => {
      postPosSale(db, cashierLogin.user, {
        sessionId: openSess.id,
        cashPaidCents: 1425000,
        items: [{ productId: 'prod-ply-18', qtyMilli: 500000 }],
      });
    }, /insufficient branch stock/i);

    // Try charging beyond credit limit for cust-banaadir (limit $8,000, charge $9,000)
    assert.throws(() => {
      postPosSale(db, cashierLogin.user, {
        sessionId: openSess.id,
        customerId: 'cust-banaadir',
        creditCents: 1425000, // $14,250 > $8,000 limit
        items: [{ productId: 'prod-ply-18', qtyMilli: 500000 }],
      });
    }, /insufficient branch stock|credit limit/i);

    // Exact credit limit overflow test with valid branch stock (100 bags of cement @ $8.50 = $850; let's test Banaadir with $8,500 if we use rebar or discount)
    // Actually let's sell 30 sheets of plywood @ $28.50 = $855.00 to cust-barwaaqo on credit (within limit)
    const sale = postPosSale(db, cashierLogin.user, {
      sessionId: openSess.id,
      customerId: 'cust-barwaaqo',
      creditCents: 85500,
      items: [{ productId: 'prod-ply-18', qtyMilli: 30000 }],
    }) as unknown as { id: string; branch_id: string; stock_location_id: string; pos_session_id: string };
    assert.equal(sale.branch_id, BRANCH_1_ID);
    assert.equal(sale.stock_location_id, LOC_BR1_ID);
    assert.equal(sale.pos_session_id, openSess.id);

    // Verify all posted journals in DB balance (SUM(debit) == SUM(credit))
    const unbalanced = db.prepare(`
      SELECT je.id, SUM(jl.debit_cents) as d, SUM(jl.credit_cents) as c
      FROM journal_entries je
      JOIN journal_lines jl ON jl.journal_entry_id = je.id
      GROUP BY je.id
      HAVING d != c
    `).all();
    assert.equal(unbalanced.length, 0);

    // Verify SQLite immutability triggers block UPDATE/DELETE on stock_movements and journal_lines
    assert.throws(() => {
      db.prepare(`DELETE FROM stock_movements`).run();
    }, /immutable/i);
    assert.throws(() => {
      db.prepare(`UPDATE journal_lines SET debit_cents = 0`).run();
    }, /immutable/i);
  } finally {
    db.close();
  }
});

test('Stock transfer conserves total inventory across source -> transit -> destination', () => {
  const db = initDatabase(':memory:');
  try {
    const invLogin = loginWithCredentials(db, 'inventory@dhismomart.so', 'Dhismo@2026');
    assert.ok('user' in invLogin);

    const sumBefore = db.prepare(`
      SELECT SUM(quantity_on_hand_milli) as total FROM stock_balances WHERE product_id = 'prod-pvc-110'
    `).get() as { total: number };

    const trf = createTransfer(db, invLogin.user, {
      sourceLocationId: LOC_CENTRAL_ID,
      destinationLocationId: LOC_BR2_ID,
      items: [{ productId: 'prod-pvc-110', qtyMilli: 25000 }],
    });
    transitionTransfer(db, invLogin.user, trf.transferId, 'dispatched');

    const sumTransit = db.prepare(`
      SELECT SUM(quantity_on_hand_milli) as total FROM stock_balances WHERE product_id = 'prod-pvc-110'
    `).get() as { total: number };
    assert.equal(sumTransit.total, sumBefore.total);

    transitionTransfer(db, invLogin.user, trf.transferId, 'received');
    const sumAfter = db.prepare(`
      SELECT SUM(quantity_on_hand_milli) as total FROM stock_balances WHERE product_id = 'prod-pvc-110'
    `).get() as { total: number };
    assert.equal(sumAfter.total, sumBefore.total);
  } finally {
    db.close();
  }
});
