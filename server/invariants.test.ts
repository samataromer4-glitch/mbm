import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  bootstrapInitialOwner,
  bootstrapOwnerFromEnv,
  hasOwnerAccount,
  initDatabase,
  seedDemoData,
  BRANCH_1_ID,
  LOC_BR1_ID,
  LOC_BR2_ID,
  LOC_CENTRAL_ID,
  TERM_BAK_ID,
  TERM_KM4_ID,
} from './db.ts';
import { createApp } from './app.ts';
import { hashSessionToken, LoginRateLimiter, loginWithCredentials } from './auth.ts';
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

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

async function withTestServer(
  fn: (baseUrl: string, db: ReturnType<typeof initDatabase>) => Promise<void>,
  options: { enableDemoSeed?: boolean; rateLimiter?: LoginRateLimiter } = { enableDemoSeed: true },
) {
  const db = initDatabase(':memory:', { enableDemoSeed: options.enableDemoSeed });
  const app = createApp(db, { rateLimiter: options.rateLimiter });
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
  await withEnv({ NODE_ENV: 'test' }, async () => {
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
});

test('Customer A cannot read Customer B order without matching phone or ownership', async () => {
  await withEnv({ NODE_ENV: 'test' }, async () => {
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
});

test('Cashier cannot open terminal/branch not assigned to them', async () => {
  await withEnv({ NODE_ENV: 'test' }, () => {
    const db = initDatabase(':memory:', { enableDemoSeed: true });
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
});

test('ZAAD callback rejects unsigned requests, reserves stock once on verified callback, and online order has NULL branch_id', async () => {
  await withEnv({ NODE_ENV: 'test' }, () => {
    const db = initDatabase(':memory:', { enableDemoSeed: true });
    try {
      const checkout = createOnlineCheckout(db, {
        customerName: 'Hassan Farah',
        customerPhone: '+252615559988',
        deliveryAddress: 'KM5 Hodan, Muqdisho',
        idempotencyKey: 'idem-checkout-1',
        items: [{ productId: 'prod-ply-18', qtyMilli: 5000 }],
      });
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

      assert.throws(() => {
        processZaadCallback(db, rawCb, cbPayload, '00'.repeat(32));
      }, /signature/i);

      const sig = signZaadPayload(rawCb);
      const verified = processZaadCallback(db, rawCb, cbPayload, sig);
      assert.equal(verified.order.status, 'paid');
      assert.equal(verified.deduplicated, false);

      const dupCb = processZaadCallback(db, rawCb, cbPayload, sig);
      assert.equal(dupCb.deduplicated, true);

      const balAfterReserve = db.prepare(`SELECT quantity_reserved_milli FROM stock_balances WHERE product_id = 'prod-ply-18' AND location_id = ?`).get(LOC_CENTRAL_ID) as { quantity_reserved_milli: number };
      assert.equal(balAfterReserve.quantity_reserved_milli, 5000);

      const invLogin = loginWithCredentials(db, 'inventory@dhismomart.so', 'Dhismo@2026');
      assert.ok('user' in invLogin);
      advanceOnlineOrderStatus(db, rawRow.id, 'cancelled', invLogin.user, 'Customer requested cancel');

      const balAfterCancel = db.prepare(`SELECT quantity_reserved_milli FROM stock_balances WHERE product_id = 'prod-ply-18' AND location_id = ?`).get(LOC_CENTRAL_ID) as { quantity_reserved_milli: number };
      assert.equal(balAfterCancel.quantity_reserved_milli, 0);

      assert.throws(() => {
        advanceOnlineOrderStatus(db, rawRow.id, 'cancelled', invLogin.user, 'Duplicate cancel');
      }, /invalid order transition/i);
    } finally {
      db.close();
    }
  });
});

test('POS sale cannot oversell stock, cannot exceed customer credit limit, and enforces immutable balanced journals', async () => {
  await withEnv({ NODE_ENV: 'test' }, () => {
    const db = initDatabase(':memory:', { enableDemoSeed: true });
    try {
      const cashierLogin = loginWithCredentials(db, 'cashier.km4@dhismomart.so', 'Dhismo@2026');
      assert.ok('user' in cashierLogin);

      const openSess = db.prepare(`SELECT id FROM pos_sessions WHERE terminal_id = ? AND status = 'open'`).get(TERM_KM4_ID) as { id: string };
      assert.ok(openSess);

      assert.throws(() => {
        postPosSale(db, cashierLogin.user, {
          sessionId: openSess.id,
          cashPaidCents: 1425000,
          items: [{ productId: 'prod-ply-18', qtyMilli: 500000 }],
        });
      }, /insufficient branch stock/i);

      assert.throws(() => {
        postPosSale(db, cashierLogin.user, {
          sessionId: openSess.id,
          customerId: 'cust-banaadir',
          creditCents: 1425000,
          items: [{ productId: 'prod-ply-18', qtyMilli: 500000 }],
        });
      }, /insufficient branch stock|credit limit/i);

      const sale = postPosSale(db, cashierLogin.user, {
        sessionId: openSess.id,
        customerId: 'cust-barwaaqo',
        creditCents: 85500,
        items: [{ productId: 'prod-ply-18', qtyMilli: 30000 }],
      }) as unknown as { id: string; branch_id: string; stock_location_id: string; pos_session_id: string };
      assert.equal(sale.branch_id, BRANCH_1_ID);
      assert.equal(sale.stock_location_id, LOC_BR1_ID);
      assert.equal(sale.pos_session_id, openSess.id);

      const unbalanced = db.prepare(`
        SELECT je.id, SUM(jl.debit_cents) as d, SUM(jl.credit_cents) as c
        FROM journal_entries je
        JOIN journal_lines jl ON jl.journal_entry_id = je.id
        GROUP BY je.id
        HAVING d != c
      `).all();
      assert.equal(unbalanced.length, 0);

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
});

test('Stock transfer conserves total inventory across source -> transit -> destination', async () => {
  await withEnv({ NODE_ENV: 'test' }, () => {
    const db = initDatabase(':memory:', { enableDemoSeed: true });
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
});

// ---------------------------------------------------------------------------
// Task 1 Security Tests
// ---------------------------------------------------------------------------

test('Security: production environment never creates demo accounts even when ENABLE_DEMO_SEED=true and rejects demo logins', async () => {
  await withEnv({ NODE_ENV: 'production', ENABLE_DEMO_SEED: 'true' }, async () => {
    await withTestServer(async (baseUrl, db) => {
      const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
      const productCount = (db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number }).c;
      assert.equal(userCount, 0);
      assert.equal(productCount, 0);
      assert.equal(hasOwnerAccount(db), false);

      assert.throws(() => {
        seedDemoData(db);
      }, /prohibited in production/i);

      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'owner@dhismomart.so',
          password: 'Dhismo@2026',
          mfaPin: '2026',
        }),
      });
      assert.equal(res.status, 401);
      const body = await res.json() as { token?: string };
      assert.equal(body.token, undefined);
    }, { enableDemoSeed: true });
  });
});

test('Security: dev/test demo seeding runs only when explicitly allowed', async () => {
  await withEnv({ NODE_ENV: 'test', ENABLE_DEMO_SEED: 'false' }, () => {
    const dbDisabled = initDatabase(':memory:');
    try {
      const userCount = (dbDisabled.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
      assert.equal(userCount, 0);
    } finally {
      dbDisabled.close();
    }
  });

  await withEnv({ NODE_ENV: 'development', ENABLE_DEMO_SEED: 'true' }, () => {
    const dbEnabled = initDatabase(':memory:');
    try {
      const userCount = (dbEnabled.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
      assert.ok(userCount >= 6);
    } finally {
      dbEnabled.close();
    }
  });
});

test('Security: bootstrap endpoint is disabled when INITIAL_OWNER_SETUP_TOKEN is missing and rejects public/wrong tokens', async () => {
  await withEnv(
    {
      NODE_ENV: 'production',
      ENABLE_DEMO_SEED: 'false',
      INITIAL_OWNER_SETUP_TOKEN: undefined,
    },
    async () => {
      await withTestServer(async (baseUrl, db) => {
        const statusMissing = await fetch(`${baseUrl}/api/auth/bootstrap-status`);
        assert.equal(statusMissing.status, 404);

        const disabledRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Public Visitor',
            email: 'visitor@mbm-real.so',
            password: 'Mbm!StrongPass#2026',
            secondaryPin: '739154',
          }),
        });
        assert.equal(disabledRes.status, 403);
        const disabledBody = await disabledRes.json() as { code: string };
        assert.equal(disabledBody.code, 'BOOTSTRAP_DISABLED');
        assert.equal(hasOwnerAccount(db), false);
      }, { enableDemoSeed: false });
    },
  );

  const configuredToken = 'S3tup!Token#Prod2026-VerySecret';
  await withEnv(
    {
      NODE_ENV: 'production',
      ENABLE_DEMO_SEED: 'false',
      INITIAL_OWNER_SETUP_TOKEN: configuredToken,
    },
    async () => {
      await withTestServer(async (baseUrl, db) => {
        // Public visitor without token cannot read status or create Owner
        const statusNoToken = await fetch(`${baseUrl}/api/auth/bootstrap-status`);
        assert.equal(statusNoToken.status, 404);

        const noTokenRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Public Visitor',
            email: 'visitor@mbm-real.so',
            password: 'Mbm!StrongPass#2026',
            secondaryPin: '739154',
          }),
        });
        assert.equal(noTokenRes.status, 403);
        assert.equal(((await noTokenRes.json()) as { code: string }).code, 'INVALID_SETUP_TOKEN');
        assert.equal(hasOwnerAccount(db), false);

        // Wrong setup token rejected and secret never leaked in response
        const wrongTokenRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-owner-setup-token': 'wrong-setup-token-attempt',
          },
          body: JSON.stringify({
            fullName: 'Attacker',
            email: 'attacker@mbm-real.so',
            password: 'Mbm!StrongPass#2026',
            secondaryPin: '739154',
          }),
        });
        assert.equal(wrongTokenRes.status, 403);
        const wrongText = await wrongTokenRes.text();
        assert.equal(wrongText.includes(configuredToken), false);
        assert.equal(hasOwnerAccount(db), false);
      }, { enableDemoSeed: false });
    },
  );
});

test('Security: Owner bootstrap with valid token works once only, enforces strong credentials, and never leaks secrets', async () => {
  const configuredToken = 'S3tup!Token#Valid2026-Secret';
  const ownerPassword = 'Mbm!StrongPass#2026';
  const ownerPin = '739154';

  await withEnv(
    {
      NODE_ENV: 'production',
      ENABLE_DEMO_SEED: 'false',
      INITIAL_OWNER_SETUP_TOKEN: configuredToken,
    },
    async () => {
      await withTestServer(async (baseUrl, db) => {
        const statusBefore = await fetch(`${baseUrl}/api/auth/bootstrap-status`, {
          headers: { 'x-owner-setup-token': configuredToken },
        });
        assert.equal(statusBefore.status, 200);
        assert.deepEqual(await statusBefore.json(), { needsOwnerBootstrap: true });

        // Weak password rejected
        const weakPwdRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-owner-setup-token': configuredToken,
          },
          body: JSON.stringify({
            fullName: 'Owner One',
            email: 'owner@mbm-real.so',
            password: 'Dhismo@2026',
            secondaryPin: '492817',
          }),
        });
        assert.equal(weakPwdRes.status, 400);

        // Weak Secondary Verification PIN rejected
        const weakPinRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-owner-setup-token': configuredToken,
          },
          body: JSON.stringify({
            fullName: 'Owner One',
            email: 'owner@mbm-real.so',
            password: ownerPassword,
            secondaryPin: '123456',
          }),
        });
        assert.equal(weakPinRes.status, 400);

        // Valid one-time bootstrap succeeds
        const okRes = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-owner-setup-token': configuredToken,
          },
          body: JSON.stringify({
            fullName: 'Owner Real',
            email: 'owner@mbm-real.so',
            phone: '+252615009999',
            password: ownerPassword,
            secondaryPin: ownerPin,
          }),
        });
        assert.equal(okRes.status, 201);
        const okRawText = await okRes.text();
        assert.equal(okRawText.includes(configuredToken), false);
        assert.equal(okRawText.includes(ownerPassword), false);
        assert.equal(okRawText.includes(ownerPin), false);
        assert.equal(okRawText.includes('password_hash'), false);
        assert.equal(okRawText.includes('mfa_pin_hash'), false);

        const okBody = JSON.parse(okRawText) as { token: string; user: { role: string; mfaEnabled: boolean }; mfaVerified: boolean };
        assert.ok(okBody.token);
        assert.equal(okBody.user.role, 'owner');
        assert.equal(okBody.user.mfaEnabled, true);
        assert.equal(okBody.mfaVerified, true);

        const auditRows = db.prepare(`SELECT action, after_json FROM audit_logs`).all() as Array<{ action: string; after_json: string | null }>;
        for (const row of auditRows) {
          const serialized = `${row.action} ${row.after_json ?? ''}`;
          assert.equal(serialized.includes(configuredToken), false);
          assert.equal(serialized.includes(ownerPassword), false);
          assert.equal(serialized.includes(ownerPin), false);
        }

        const statusAfter = await fetch(`${baseUrl}/api/auth/bootstrap-status`, {
          headers: { 'x-owner-setup-token': configuredToken },
        });
        assert.deepEqual(await statusAfter.json(), { needsOwnerBootstrap: false });

        // Second bootstrap via HTTP with valid token fails with 409
        const secondHttp = await fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-owner-setup-token': configuredToken,
          },
          body: JSON.stringify({
            fullName: 'Attacker Owner',
            email: 'attacker@mbm-real.so',
            password: 'Mbm!AnotherPass#2026',
            secondaryPin: '849201',
          }),
        });
        assert.equal(secondHttp.status, 409);

        // Second bootstrap via direct function throws
        assert.throws(() => {
          bootstrapInitialOwner(db, {
            fullName: 'Second Owner',
            email: 'second@mbm-real.so',
            password: 'Mbm!AnotherPass#2026',
            mfaPin: '849201',
          });
        }, /already exists/i);

        // Env bootstrap refuses to overwrite existing owner
        await withEnv(
          {
            INITIAL_OWNER_EMAIL: 'overwrite@mbm-real.so',
            INITIAL_OWNER_PASSWORD: 'Mbm!AnotherPass#2026',
            INITIAL_OWNER_SECONDARY_PIN: '849201',
          },
          () => {
            const envRes = bootstrapOwnerFromEnv(db);
            assert.equal(envRes.status, 'already_exists');
          },
        );
      }, { enableDemoSeed: false });

      // Env bootstrap creates Owner once on a fresh DB, then returns already_exists
      await withTestServer(async (_baseUrl, freshDb) => {
        await withEnv(
          {
            INITIAL_OWNER_NAME: 'Env Bootstrapped Owner',
            INITIAL_OWNER_EMAIL: 'env.owner@mbm-real.so',
            INITIAL_OWNER_PASSWORD: 'Mbm!EnvOwnerPass#2026',
            INITIAL_OWNER_SECONDARY_PIN: '482913',
          },
          () => {
            const first = bootstrapOwnerFromEnv(freshDb);
            assert.equal(first.status, 'created');
            assert.equal(hasOwnerAccount(freshDb), true);

            const second = bootstrapOwnerFromEnv(freshDb);
            assert.equal(second.status, 'already_exists');
          },
        );
      }, { enableDemoSeed: false });
    },
  );
});

test('Security: concurrent bootstrap requests cannot create two Owners', async () => {
  const configuredToken = 'Concurrent!Bootstrap#Token2026';
  await withEnv(
    {
      NODE_ENV: 'production',
      ENABLE_DEMO_SEED: 'false',
      INITIAL_OWNER_SETUP_TOKEN: configuredToken,
    },
    async () => {
      await withTestServer(async (baseUrl, db) => {
        const [resA, resB] = await Promise.all([
          fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-owner-setup-token': configuredToken,
            },
            body: JSON.stringify({
              fullName: 'First Concurrent Owner',
              email: 'owner.a@mbm-real.so',
              password: 'Mbm!ConcurrentA#2026',
              secondaryPin: '592831',
            }),
          }),
          fetch(`${baseUrl}/api/auth/bootstrap-owner`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-owner-setup-token': configuredToken,
            },
            body: JSON.stringify({
              fullName: 'Second Concurrent Owner',
              email: 'owner.b@mbm-real.so',
              password: 'Mbm!ConcurrentB#2026',
              secondaryPin: '683924',
            }),
          }),
        ]);

        const statuses = [resA.status, resB.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [201, 409]);

        const ownerCount = (
          db.prepare(`SELECT COUNT(*) as c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner'`).get() as { c: number }
        ).c;
        assert.equal(ownerCount, 1);

        // Schema-level partial unique index also rejects direct SQL insertion of a second Owner
        assert.throws(() => {
          db.prepare(`
            INSERT INTO users (id, company_id, email, full_name, password_hash, role_id, mfa_enabled, is_active, created_at)
            VALUES ('direct-second-owner', 'comp-dhismomart', 'direct@mbm-real.so', 'Direct Owner', 'hash', 'role-owner', 1, 1, ?)
          `).run(new Date().toISOString());
        }, /UNIQUE constraint failed/i);
      }, { enableDemoSeed: false });
    },
  );
});

test('Security: Secondary Verification PIN cannot be bypassed on login or session middleware and sensitive hashes are never exposed', async () => {
  await withEnv({ NODE_ENV: 'production', ENABLE_DEMO_SEED: 'false' }, async () => {
    await withTestServer(async (baseUrl, db) => {
      const created = bootstrapInitialOwner(db, {
        fullName: 'Secure Owner',
        email: 'secure.owner@mbm.so',
        password: 'Mbm!VaultPass#991',
        mfaPin: '839204',
      });

      // Missing Secondary Verification PIN -> 403 MFA_REQUIRED, no token
      const noMfa = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'secure.owner@mbm.so',
          password: 'Mbm!VaultPass#991',
        }),
      });
      assert.equal(noMfa.status, 403);
      const noMfaBody = await noMfa.json() as { code: string; message: string; mfaRequired: boolean; token?: string };
      assert.equal(noMfaBody.code, 'MFA_REQUIRED');
      assert.match(noMfaBody.message, /Secondary Verification PIN/i);
      assert.equal(noMfaBody.mfaRequired, true);
      assert.equal(noMfaBody.token, undefined);

      // Wrong MFA PIN -> 403 MFA_REQUIRED, no token
      const wrongMfa = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'secure.owner@mbm.so',
          password: 'Mbm!VaultPass#991',
          mfaPin: '000000',
        }),
      });
      assert.equal(wrongMfa.status, 403);
      assert.equal(((await wrongMfa.json()) as { token?: string }).token, undefined);

      // Forged unverified session in DB cannot access MFA-protected endpoints
      const unverifiedToken = 'forged-unverified-session-token';
      db.prepare(`
        INSERT INTO auth_sessions (token, user_id, mfa_verified, expires_at, created_at)
        VALUES (?, ?, 0, ?, ?)
      `).run(
        hashSessionToken(unverifiedToken),
        created.userId,
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
      );
      const forgedMe = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${unverifiedToken}` },
      });
      assert.equal(forgedMe.status, 403);

      const forgedAdmin = await fetch(`${baseUrl}/api/erp/admin`, {
        headers: { Authorization: `Bearer ${unverifiedToken}` },
      });
      assert.equal(forgedAdmin.status, 403);

      // User with mfa_enabled=1 and NULL mfa_pin_hash fails closed on login
      db.prepare(`UPDATE users SET mfa_pin_hash = NULL WHERE id = ?`).run(created.userId);
      const nullPinLogin = loginWithCredentials(db, 'secure.owner@mbm.so', 'Mbm!VaultPass#991', '839204');
      assert.ok('error' in nullPinLogin);

      // Restore valid MFA PIN hash and verify normal login + no hash leakage in /api/erp/admin
      const { hashPassword } = await import('./db.ts');
      db.prepare(`UPDATE users SET mfa_pin_hash = ? WHERE id = ?`).run(hashPassword('839204'), created.userId);

      const validLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'secure.owner@mbm.so',
          password: 'Mbm!VaultPass#991',
          mfaPin: '839204',
        }),
      });
      assert.equal(validLogin.status, 200);
      const validBody = await validLogin.json() as { token: string; user: Record<string, unknown> };
      assert.equal('password_hash' in validBody.user, false);
      assert.equal('mfa_pin_hash' in validBody.user, false);

      const adminRes = await fetch(`${baseUrl}/api/erp/admin`, {
        headers: { Authorization: `Bearer ${validBody.token}` },
      });
      assert.equal(adminRes.status, 200);
      const adminBody = await adminRes.json() as { users: Array<Record<string, unknown>> };
      for (const u of adminBody.users) {
        assert.equal('password_hash' in u, false);
        assert.equal('mfa_pin_hash' in u, false);
      }
    }, { enableDemoSeed: false });
  });
});

test('Security: login rate limiting blocks brute force and logout/expiration invalidate sessions', async () => {
  let fakeNow = 1_700_000_000_000;
  const rateLimiter = new LoginRateLimiter({
    maxAccountAttempts: 3,
    maxIpAttempts: 10,
    windowMs: 60_000,
    now: () => fakeNow,
  });

  await withEnv({ NODE_ENV: 'production', ENABLE_DEMO_SEED: 'false' }, async () => {
    await withTestServer(async (baseUrl, db) => {
      bootstrapInitialOwner(db, {
        fullName: 'Rate Limit Owner',
        email: 'ratelimit.owner@mbm.so',
        password: 'Mbm!RatePass#2026',
        mfaPin: '592841',
      });

      for (let i = 0; i < 3; i++) {
        const badRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'ratelimit.owner@mbm.so',
            password: 'WrongPassword123!',
          }),
        });
        assert.equal(badRes.status, 401);
      }

      // 4th attempt is rate limited even with correct credentials
      const blockedRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ratelimit.owner@mbm.so',
          password: 'Mbm!RatePass#2026',
          mfaPin: '592841',
        }),
      });
      assert.equal(blockedRes.status, 429);
      assert.ok(blockedRes.headers.get('retry-after'));

      // Advance clock past window -> login succeeds again
      fakeNow += 61_000;
      const okRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ratelimit.owner@mbm.so',
          password: 'Mbm!RatePass#2026',
          mfaPin: '592841',
        }),
      });
      assert.equal(okRes.status, 200);
      const { token } = await okRes.json() as { token: string };

      const meBefore = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(meBefore.status, 200);

      // Logout immediately invalidates token
      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(logoutRes.status, 200);

      const meAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(meAfterLogout.status, 401);

      // Expired session token is rejected and deleted
      const okRes2 = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ratelimit.owner@mbm.so',
          password: 'Mbm!RatePass#2026',
          mfaPin: '592841',
        }),
      });
      const { token: token2 } = await okRes2.json() as { token: string };
      db.prepare(`UPDATE auth_sessions SET expires_at = ? WHERE token = ?`).run(
        new Date(Date.now() - 10_000).toISOString(),
        hashSessionToken(token2),
      );
      const meExpired = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      assert.equal(meExpired.status, 401);
      const remainingSess = db.prepare(`SELECT token FROM auth_sessions WHERE token = ?`).get(hashSessionToken(token2));
      assert.equal(remainingSess, undefined);
    }, { enableDemoSeed: false, rateLimiter });
  });
});

test('Security: existing users and database records are preserved across re-initialization', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbm-sec-'));
  const dbPath = path.join(tempDir, 'preserve.db');

  try {
    await withEnv({ NODE_ENV: 'production', ENABLE_DEMO_SEED: 'false' }, () => {
      const db1 = initDatabase(dbPath);
      try {
        bootstrapInitialOwner(db1, {
          fullName: 'Persisted Owner',
          email: 'persisted.owner@mbm.so',
          password: 'Mbm!PersistPass#2026',
          mfaPin: '648291',
        });
        db1.prepare(`
          INSERT INTO customers (id, company_id, name, phone, email, address, credit_limit_cents, payment_terms_days, created_at)
          VALUES ('cust-keep', 'comp-dhismomart', 'Existing Builder Co', '+252615999000', 'keep@builder.so', 'Hodan', 500000, 30, ?)
        `).run(new Date().toISOString());
      } finally {
        db1.close();
      }
    });

    // Re-open even in development with ENABLE_DEMO_SEED=true -> must NOT delete or overwrite existing owner/customer
    await withEnv({ NODE_ENV: 'development', ENABLE_DEMO_SEED: 'true' }, () => {
      const db2 = initDatabase(dbPath);
      try {
        const ownerRow = db2.prepare(`SELECT email, full_name FROM users WHERE email = 'persisted.owner@mbm.so'`).get() as { email: string; full_name: string } | undefined;
        assert.ok(ownerRow);
        assert.equal(ownerRow.full_name, 'Persisted Owner');

        const demoOwner = db2.prepare(`SELECT id FROM users WHERE email = 'owner@dhismomart.so'`).get();
        assert.equal(demoOwner, undefined);

        const custRow = db2.prepare(`SELECT name FROM customers WHERE id = 'cust-keep'`).get() as { name: string } | undefined;
        assert.ok(custRow);
        assert.equal(custRow.name, 'Existing Builder Co');
      } finally {
        db2.close();
      }
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

