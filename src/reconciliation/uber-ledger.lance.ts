// LanceDB persistence adapter for the Uber reconciliation ledger
// (bakery_reconciliation_uber_ledger). This is the state machine, so every
// mutation that Mongo did with findOneAndUpdate({_id, state:from}) becomes a
// withRowLock read → check-condition → write here (casApply). The single-writer
// invariant in src/db/lance.ts is what makes this a correct compare-and-set.

import type { UberLedgerRow, UberLedgerState, LedgerFilter } from './uber-ledger.js';
import {
  getTable, openTableOrNull, withRowLock, packJson, parseJson,
  schema, f, eq, lit, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_uber_ledger';
const S = schema([
  f.str('id'),
  f.str('location_code'),
  f.str('pay_period_start'),
  f.str('expected_settlement_date'),
  f.str('state'),
  f.bool('needs_operator_review'),
  f.str('updated_at'),
  f.str('payload_json'),
]);

const DATE_FIELDS = [
  'lastRunStartedAt', 'lastRunCompletedAt', 'previewedAt', 'createdAt', 'updatedAt',
] as const;

function toRow(doc: UberLedgerRow) {
  return {
    id:                       doc._id,
    location_code:            doc.locationCode,
    pay_period_start:         doc.payPeriodStart,
    expected_settlement_date: doc.expectedSettlementDate,
    state:                    doc.state,
    needs_operator_review:    !!doc.needsOperatorReview,
    updated_at:               new Date(doc.updatedAt).toISOString(),
    payload_json:             packJson(doc),
  };
}

function fromRow(payload: string): UberLedgerRow {
  const doc = parseJson<UberLedgerRow>(payload);
  reviveDates(doc, DATE_FIELDS as unknown as string[]);
  return doc;
}

async function writeRow(doc: UberLedgerRow): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([toRow(doc)]);
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

/** Backfill (Mongo→Lance): merge-upsert rows verbatim, preserving state/timestamps. */
export async function backfill(docs: UberLedgerRow[]): Promise<number> {
  if (!docs.length) return 0;
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(docs.map(toRow));
  return docs.length;
}

export async function getRow(id: string): Promise<UberLedgerRow | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', id)).limit(1).toArray();
  return rows.length ? fromRow(rows[0].payload_json) : null;
}

/** Idempotent insert — returns the existing row if present, else inserts `doc`. */
export async function insertIfAbsent(doc: UberLedgerRow): Promise<UberLedgerRow> {
  return withRowLock(`${TABLE}:${doc._id}`, async () => {
    const existing = await getRow(doc._id);
    if (existing) return existing;
    await writeRow(doc);
    return doc;
  });
}

/** Compare-and-set: apply `mutate` iff the row exists AND matches `predicate`
 *  (a SQL boolean over the row's columns, evaluated together with id). Returns
 *  the updated row, or null if there was no matching row (not found OR the
 *  predicate — e.g. a stale from-state — failed). Mirrors findOneAndUpdate. */
export async function casApply(
  id: string,
  predicate: string,
  mutate: (doc: UberLedgerRow) => void,
): Promise<UberLedgerRow | null> {
  return withRowLock(`${TABLE}:${id}`, async () => {
    const t = await openTableOrNull(TABLE);
    if (!t) return null;
    const rows = await t.query().where(`${eq('id', id)} AND (${predicate})`).limit(1).toArray();
    if (!rows.length) return null;
    const doc = fromRow(rows[0].payload_json);
    mutate(doc);
    await writeRow(doc);
    return doc;
  });
}

/** Unconditional patch by id (used for preview persistence, orthogonal to
 *  state). Returns the updated row, or null if the id doesn't exist. */
export async function patchRow(id: string, patch: Partial<UberLedgerRow>): Promise<UberLedgerRow | null> {
  return casApply(id, '1 = 1', doc => { Object.assign(doc, patch); });
}

/** Promote expected rows whose settlement date has passed to ready. Returns
 *  the count moved. Sweep semantics (matches Mongo updateMany). */
export async function promoteExpired(today: string, now: Date): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  const rows = await t.query()
    .where(`state = 'expected' AND expected_settlement_date <= ${lit(today)}`)
    .toArray();
  if (!rows.length) return 0;
  const updated = rows.map(r => {
    const doc = fromRow(r.payload_json);
    doc.state = 'ready';
    doc.updatedAt = now;
    return toRow(doc);
  });
  const wt = await getTable(TABLE, S);
  await wt.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(updated);
  return rows.length;
}

export async function listLedger(filter: LedgerFilter): Promise<UberLedgerRow[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const clauses: string[] = [];
  if (filter.state) {
    const states = Array.isArray(filter.state) ? filter.state : [filter.state];
    clauses.push(`state IN (${states.map(s => lit(s)).join(', ')})`);
  }
  if (filter.locationCode)   clauses.push(eq('location_code', filter.locationCode));
  if (filter.payPeriodStart) clauses.push(eq('pay_period_start', filter.payPeriodStart));
  if (filter.needsOperatorReview !== undefined) clauses.push(eq('needs_operator_review', filter.needsOperatorReview));
  const limit = Math.min(Math.max(filter.limit ?? 500, 1), 5000);

  let q = t.query();
  if (clauses.length) q = q.where(clauses.join(' AND '));
  const rows = await q.toArray();
  return rows.map(r => fromRow(r.payload_json))
    // payPeriodStart desc, then locationCode asc — mirrors the Mongo sort.
    .sort((a, b) =>
      a.payPeriodStart === b.payPeriodStart
        ? a.locationCode.localeCompare(b.locationCode)
        : (a.payPeriodStart < b.payPeriodStart ? 1 : -1))
    .slice(0, limit);
}

/** Admin: delete all ledger rows. Returns the count removed. */
export async function purge(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  const n = await t.countRows();
  if (n > 0) await t.delete('1 = 1');
  return n;
}

export { TABLE as UBER_LEDGER_TABLE, S as UBER_LEDGER_SCHEMA, toRow as ledgerToRow, fromRow as ledgerFromRow, writeRow as ledgerWriteRow };
