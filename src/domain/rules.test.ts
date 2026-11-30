import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBaseQtyMilli,
  calculateLineTotalCents,
  calculateWeightedAverageCostCents,
  canChargeCredit,
  canFulfillQty,
  canTransitionExpense,
  canTransitionOnlineOrder,
  canTransitionTransfer,
  computeAgingBucket,
  computeAvailableQtyMilli,
  computeCreditAvailableCents,
  formatUSD,
  fromCents,
  toCents,
  toQtyMilli,
  validateBalancedJournal,
} from './rules';

test('exact money conversion avoids floating-point drift', () => {
  assert.equal(toCents('12.34'), 1234);
  assert.equal(toCents(0.1) + toCents(0.2), 30);
  assert.equal(fromCents(1234), '12.34');
  assert.equal(formatUSD(125050), '$1,250.50');
  assert.equal(formatUSD(-4500), '-$45.00');
});

test('unit conversion and line totals compute accurately', () => {
  const qtyMilli = toQtyMilli(2.5); // 2.5 tons
  const conversionMilli = toQtyMilli(20); // 1 ton = 20 bags
  assert.equal(calculateBaseQtyMilli(qtyMilli, conversionMilli), 50000); // 50 bags
  assert.equal(calculateLineTotalCents(toQtyMilli(3), 1250, 150), 3600); // 3 * $12.50 - $1.50 = $36.00
});

test('inventory availability and negative-stock guardrails work', () => {
  assert.equal(computeAvailableQtyMilli(100000, 25000), 75000);
  assert.equal(canFulfillQty(100000, 25000, 75000, false), true);
  assert.equal(canFulfillQty(100000, 25000, 76000, false), false);
  assert.equal(canFulfillQty(100000, 25000, 76000, true), true);
});

test('weighted average cost valuation computes exact new average', () => {
  // 100 units @ $10.00 + 100 units @ $14.00 => 200 units @ $12.00
  const newAvg = calculateWeightedAverageCostCents(
    toQtyMilli(100),
    1000,
    toQtyMilli(100),
    1400,
  );
  assert.equal(newAvg, 1200);
});

test('customer credit limit enforcement checks exact balance', () => {
  assert.equal(computeCreditAvailableCents(500000, 320000), 180000);
  assert.equal(canChargeCredit(500000, 320000, 180000), true);
  assert.equal(canChargeCredit(500000, 320000, 180001), false);
});

test('double-entry journal validation enforces balanced debits and credits', () => {
  const ok = validateBalancedJournal([
    { accountId: '1000', debitCents: 15000, creditCents: 0 },
    { accountId: '4000', debitCents: 0, creditCents: 15000 },
  ]);
  assert.equal(ok.valid, true);
  assert.equal(ok.totalDebitCents, 15000);

  const unbalanced = validateBalancedJournal([
    { accountId: '1000', debitCents: 15000, creditCents: 0 },
    { accountId: '4000', debitCents: 0, creditCents: 14900 },
  ]);
  assert.equal(unbalanced.valid, false);
});

test('state machine transitions and aging buckets match specification', () => {
  assert.equal(canTransitionOnlineOrder('pending_payment', 'paid'), true);
  assert.equal(canTransitionOnlineOrder('paid', 'fulfilled'), true);
  assert.equal(canTransitionOnlineOrder('pending_payment', 'fulfilled'), false);
  assert.equal(canTransitionTransfer('draft', 'dispatched'), true);
  assert.equal(canTransitionTransfer('received', 'dispatched'), false);
  assert.equal(canTransitionExpense('submitted', 'approved'), true);
  assert.equal(canTransitionExpense('posted', 'draft'), false);

  assert.equal(computeAgingBucket(0), 'current');
  assert.equal(computeAgingBucket(15), '0-30');
  assert.equal(computeAgingBucket(45), '31-60');
  assert.equal(computeAgingBucket(75), '61-90');
  assert.equal(computeAgingBucket(120), '90+');
});
