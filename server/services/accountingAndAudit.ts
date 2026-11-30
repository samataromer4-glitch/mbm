import type { DatabaseSync } from 'node:sqlite';
import type { JournalLineInput } from '../../src/domain/types.ts';
import { validateBalancedJournal } from '../../src/domain/rules.ts';
import { COMPANY_ID, newId } from '../db.ts';

export function nextSequenceNumber(db: DatabaseSync, table: string, column: string, prefix: string): string {
  const row = db.prepare(`SELECT count(*) as cnt FROM ${table}`).get() as { cnt: number };
  const seq = String((row?.cnt ?? 0) + 1).padStart(4, '0');
  return `${prefix}-${seq}`;
}

export function writeAuditLog(
  db: DatabaseSync,
  params: {
    actorId: string | null;
    actorName: string;
    action: string;
    recordType: string;
    recordId: string;
    beforeObj?: unknown;
    afterObj?: unknown;
    ipAddress?: string | null;
  },
): void {
  db.prepare(`
    INSERT INTO audit_logs (id, company_id, actor_id, actor_name, action, record_type, record_id, before_json, after_json, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    newId(),
    COMPANY_ID,
    params.actorId,
    params.actorName,
    params.action,
    params.recordType,
    params.recordId,
    params.beforeObj !== undefined ? JSON.stringify(params.beforeObj) : null,
    params.afterObj !== undefined ? JSON.stringify(params.afterObj) : null,
    params.ipAddress ?? null,
    new Date().toISOString(),
  );
}

export function writeOutboxEvent(
  db: DatabaseSync,
  params: {
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: unknown;
  },
): void {
  db.prepare(`
    INSERT INTO outbox_events (id, company_id, event_type, aggregate_type, aggregate_id, payload_json, status, attempts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)
  `).run(
    newId(),
    COMPANY_ID,
    params.eventType,
    params.aggregateType,
    params.aggregateId,
    JSON.stringify(params.payload),
    new Date().toISOString(),
  );
}

export function postBalancedJournal(
  db: DatabaseSync,
  params: {
    sourceType: string;
    sourceId: string;
    description: string;
    postedBy: string | null;
    lines: JournalLineInput[];
    isReversal?: boolean;
    reversedEntryId?: string | null;
  },
): string {
  const check = validateBalancedJournal(params.lines);
  if (!check.valid) {
    throw new Error(check.error || 'Unbalanced accounting journal');
  }

  const entryId = newId();
  const entryNumber = nextSequenceNumber(db, 'journal_entries', 'entry_number', 'JE-2026');
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO journal_entries (id, company_id, entry_number, source_type, source_id, description, status, is_reversal, reversed_entry_id, posted_by, posted_at)
    VALUES (?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?)
  `).run(
    entryId,
    COMPANY_ID,
    entryNumber,
    params.sourceType,
    params.sourceId,
    params.description,
    params.isReversal ? 1 : 0,
    params.reversedEntryId ?? null,
    params.postedBy,
    now,
  );

  const insertLine = db.prepare(`
    INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_cents, credit_cents, memo)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const line of params.lines) {
    insertLine.run(
      newId(),
      entryId,
      line.accountId,
      Math.round(line.debitCents),
      Math.round(line.creditCents),
      line.memo ?? null,
    );
  }

  return entryId;
}

export function reverseJournalEntry(
  db: DatabaseSync,
  journalEntryId: string,
  actorId: string,
  actorName: string,
  reason: string,
): string {
  const orig = db.prepare(`SELECT * FROM journal_entries WHERE id = ? AND company_id = ?`).get(journalEntryId, COMPANY_ID) as {
    id: string;
    entry_number: string;
    description: string;
    is_reversal: number;
  } | undefined;

  if (!orig) {
    throw new Error('Journal entry not found.');
  }

  const alreadyReversed = db.prepare(`SELECT id FROM journal_entries WHERE reversed_entry_id = ?`).get(journalEntryId);
  if (alreadyReversed) {
    throw new Error('This journal entry has already been reversed.');
  }

  const origLines = db.prepare(`
    SELECT account_id, debit_cents, credit_cents, memo
    FROM journal_lines
    WHERE journal_entry_id = ?
  `).all(journalEntryId) as Array<{ account_id: string; debit_cents: number; credit_cents: number; memo: string | null }>;

  const reversedLines: JournalLineInput[] = origLines.map((l) => ({
    accountId: l.account_id,
    debitCents: l.credit_cents,
    creditCents: l.debit_cents,
    memo: `Reversal of ${orig.entry_number}: ${reason}`,
  }));

  let revId = '';
  db.exec('BEGIN IMMEDIATE;');
  try {
    revId = postBalancedJournal(db, {
      sourceType: 'JOURNAL_REVERSAL',
      sourceId: orig.id,
      description: `Reversal of ${orig.entry_number} (${reason})`,
      postedBy: actorId,
      lines: reversedLines,
      isReversal: true,
      reversedEntryId: orig.id,
    });
    writeAuditLog(db, {
      actorId,
      actorName,
      action: 'JOURNAL_REVERSED',
      recordType: 'journal_entry',
      recordId: revId,
      afterObj: { reversedEntryId: orig.id, reason },
    });
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
  return revId;
}

export function getCustomerOutstandingCents(db: DatabaseSync, customerId: string): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(debit_cents), 0) - COALESCE(SUM(credit_cents), 0) as balance
    FROM customer_ledger_entries
    WHERE company_id = ? AND customer_id = ?
  `).get(COMPANY_ID, customerId) as { balance: number };
  return Math.max(0, row?.balance ?? 0);
}
