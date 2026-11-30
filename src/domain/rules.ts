import type {
  AgingBucket,
  ExpenseStatus,
  JournalLineInput,
  OnlineOrderStatus,
  TransferStatus,
} from './types.ts';

/**
 * Converts a USD number or decimal string into exact integer cents without floating-point drift.
 */
export function toCents(amount: number | string): number {
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount)) {
      throw new Error('Invalid monetary amount');
    }
    return Math.round((amount + Number.EPSILON) * 100);
  }
  const trimmed = amount.trim().replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d{1,4})?$/.test(trimmed)) {
    throw new Error(`Invalid monetary format: ${amount}`);
  }
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole, frac = ''] = unsigned.split('.');
  const paddedFrac = (frac + '00').slice(0, 2);
  const roundDigit = frac.length > 2 ? Number(frac[2]) : 0;
  let cents = Number(whole) * 100 + Number(paddedFrac);
  if (roundDigit >= 5) {
    cents += 1;
  }
  return negative ? -cents : cents;
}

export function fromCents(cents: number): string {
  const safe = Math.round(cents);
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function formatUSD(cents: number): string {
  const safe = Math.round(cents);
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100).toLocaleString('en-US');
  const frac = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}$${whole}.${frac}`;
}

/**
 * Quantity precision: 1.000 unit = 1000 milli-units.
 * Supports fractional construction quantities (e.g., 2.5 meters, 0.75 cubic meters).
 */
export function toQtyMilli(qty: number | string): number {
  const num = typeof qty === 'string' ? Number(qty.trim()) : qty;
  if (!Number.isFinite(num)) {
    throw new Error('Invalid quantity');
  }
  return Math.round((num + Number.EPSILON) * 1000);
}

export function formatQty(qtyMilli: number): string {
  const value = qtyMilli / 1000;
  if (Number.isInteger(value)) {
    return value.toLocaleString('en-US');
  }
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 3,
  });
}

export function calculateBaseQtyMilli(qtyMilli: number, conversionFactorMilli = 1000): number {
  if (qtyMilli < 0 || conversionFactorMilli <= 0) {
    throw new Error('Quantity and conversion factor must be positive');
  }
  return Math.round((qtyMilli * conversionFactorMilli) / 1000);
}

export function calculateLineTotalCents(
  qtyMilli: number,
  unitPriceCents: number,
  discountCents = 0,
): number {
  if (qtyMilli < 0 || unitPriceCents < 0 || discountCents < 0) {
    throw new Error('Amounts and quantities must be non-negative');
  }
  const gross = Math.round((qtyMilli * unitPriceCents) / 1000);
  return Math.max(0, gross - discountCents);
}

export function computeAvailableQtyMilli(onHandMilli: number, reservedMilli: number): number {
  return onHandMilli - reservedMilli;
}

export function canFulfillQty(
  onHandMilli: number,
  reservedMilli: number,
  requestedBaseMilli: number,
  allowNegativeStock = false,
): boolean {
  if (requestedBaseMilli <= 0) {
    return false;
  }
  if (allowNegativeStock) {
    return true;
  }
  return computeAvailableQtyMilli(onHandMilli, reservedMilli) >= requestedBaseMilli;
}

/**
 * Weighted average cost calculation per base unit in cents.
 */
export function calculateWeightedAverageCostCents(
  currentQtyMilli: number,
  currentAvgCostCents: number,
  incomingQtyMilli: number,
  incomingUnitCostCents: number,
): number {
  if (incomingQtyMilli <= 0) {
    return currentAvgCostCents;
  }
  const safeCurrentQty = Math.max(0, currentQtyMilli);
  const totalQtyMilli = safeCurrentQty + incomingQtyMilli;
  if (totalQtyMilli <= 0) {
    return incomingUnitCostCents;
  }
  const currentValue = (safeCurrentQty / 1000) * currentAvgCostCents;
  const incomingValue = (incomingQtyMilli / 1000) * incomingUnitCostCents;
  return Math.round(((currentValue + incomingValue) * 1000) / totalQtyMilli);
}

export function computeCreditAvailableCents(
  creditLimitCents: number,
  outstandingBalanceCents: number,
): number {
  return Math.max(0, creditLimitCents - outstandingBalanceCents);
}

export function canChargeCredit(
  creditLimitCents: number,
  outstandingBalanceCents: number,
  newChargeCents: number,
): boolean {
  if (newChargeCents <= 0) {
    return true;
  }
  return outstandingBalanceCents + newChargeCents <= creditLimitCents;
}

export function validateBalancedJournal(lines: JournalLineInput[]): {
  valid: boolean;
  totalDebitCents: number;
  totalCreditCents: number;
  error?: string;
} {
  if (!Array.isArray(lines) || lines.length < 2) {
    return {
      valid: false,
      totalDebitCents: 0,
      totalCreditCents: 0,
      error: 'A journal entry requires at least two lines.',
    };
  }
  let totalDebitCents = 0;
  let totalCreditCents = 0;

  for (const line of lines) {
    if (!line.accountId) {
      return {
        valid: false,
        totalDebitCents: 0,
        totalCreditCents: 0,
        error: 'Every journal line must reference an account.',
      };
    }
    if (line.debitCents < 0 || line.creditCents < 0) {
      return {
        valid: false,
        totalDebitCents: 0,
        totalCreditCents: 0,
        error: 'Debit and credit amounts cannot be negative.',
      };
    }
    if (line.debitCents > 0 && line.creditCents > 0) {
      return {
        valid: false,
        totalDebitCents: 0,
        totalCreditCents: 0,
        error: 'A single journal line cannot carry both debit and credit.',
      };
    }
    if (line.debitCents === 0 && line.creditCents === 0) {
      return {
        valid: false,
        totalDebitCents: 0,
        totalCreditCents: 0,
        error: 'Zero-value journal lines are not permitted.',
      };
    }
    totalDebitCents += Math.round(line.debitCents);
    totalCreditCents += Math.round(line.creditCents);
  }

  if (totalDebitCents <= 0 || totalDebitCents !== totalCreditCents) {
    return {
      valid: false,
      totalDebitCents,
      totalCreditCents,
      error: `Unbalanced journal: debit ${formatUSD(totalDebitCents)} != credit ${formatUSD(totalCreditCents)}`,
    };
  }

  return {
    valid: true,
    totalDebitCents,
    totalCreditCents,
  };
}

export function computeAgingBucket(daysPastDue: number): AgingBucket {
  if (daysPastDue <= 0) return 'current';
  if (daysPastDue <= 30) return '0-30';
  if (daysPastDue <= 60) return '31-60';
  if (daysPastDue <= 90) return '61-90';
  return '90+';
}

export const VALID_ONLINE_ORDER_TRANSITIONS: Record<OnlineOrderStatus, OnlineOrderStatus[]> = {
  pending_payment: ['paid', 'needs_review', 'cancelled'],
  needs_review: ['paid', 'cancelled'],
  paid: ['processing', 'ready', 'fulfilled', 'cancelled'],
  processing: ['ready', 'fulfilled', 'cancelled'],
  ready: ['fulfilled', 'cancelled'],
  fulfilled: ['returned'],
  cancelled: [],
  returned: [],
};

export function canTransitionOnlineOrder(
  from: OnlineOrderStatus,
  to: OnlineOrderStatus,
): boolean {
  return VALID_ONLINE_ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

export const VALID_TRANSFER_TRANSITIONS: Record<TransferStatus, TransferStatus[]> = {
  draft: ['dispatched', 'cancelled'],
  dispatched: ['received', 'cancelled'],
  received: [],
  cancelled: [],
};

export function canTransitionTransfer(from: TransferStatus, to: TransferStatus): boolean {
  return VALID_TRANSFER_TRANSITIONS[from]?.includes(to) ?? false;
}

export const VALID_EXPENSE_TRANSITIONS: Record<ExpenseStatus, ExpenseStatus[]> = {
  draft: ['submitted'],
  submitted: ['approved', 'rejected'],
  approved: ['posted'],
  rejected: ['draft'],
  posted: [],
};

export function canTransitionExpense(from: ExpenseStatus, to: ExpenseStatus): boolean {
  return VALID_EXPENSE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function formatMogadishuTime(utcIso: string): string {
  const date = new Date(utcIso);
  if (Number.isNaN(date.getTime())) return utcIso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Mogadishu',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}
