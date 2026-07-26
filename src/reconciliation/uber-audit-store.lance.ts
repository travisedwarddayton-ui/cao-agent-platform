// LanceDB persistence adapter for the Uber-reconciliation audit log
// (bakery_reconciliation_uber_audit). Mirrors audit_store.lance.ts: append
// pending → complete by id, with denormalised query columns (status,
// residual_amount, uber_transaction_id) alongside the JSON payload.

import type { UberReconEventDoc } from './uber-commit-types.js';
import {
  getTable, openTableOrNull, withRowLock, packJson, parseJson,
  schema, f, eq, lit, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_uber_audit';
const S = schema([
  f.str('id'),
  f.str('location_code'),
  f.str('pay_period_start'),
  f.str('started_at'),
  f.str('status'),
  f.num('residual_amount', true),
  f.str('uber_transaction_id', true),
  f.str('triggered_by'),
  f.str('payload_json'),
]);

function toRow(doc: UberReconEventDoc) {
  return {
    id:                  doc._id,
    location_code:       doc.locationCode,
    pay_period_start:    doc.payPeriodStart,
    started_at:          new Date(doc.startedAt).toISOString(),
    status:              doc.status,
    residual_amount:     doc.residualAmount ?? null,
    uber_transaction_id: doc.uberTransactionId ?? null,
    triggered_by:        doc.triggeredBy,
    payload_json:        packJson(doc),
  };
}

function fromRow(payload: string): UberReconEventDoc {
  const doc = parseJson<UberReconEventDoc>(payload);
  reviveDates(doc, ['startedAt', 'completedAt']);
  return doc;
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

/** Backfill (Mongo→Lance): merge-upsert docs verbatim. */
export async function backfill(docs: UberReconEventDoc[]): Promise<number> {
  if (!docs.length) return 0;
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(docs.map(toRow));
  return docs.length;
}

/** Insert a pending attempt with attemptNumber = 1 + prior count for the same
 *  (locationCode, payPeriodStart). Atomic per that key. Returns the event id. */
export async function appendEvent(doc: UberReconEventDoc): Promise<string> {
  return withRowLock(`${TABLE}:${doc.locationCode}:${doc.payPeriodStart}`, async () => {
    const t = await getTable(TABLE, S);
    const prior = await t.query()
      .where(`${eq('location_code', doc.locationCode)} AND ${eq('pay_period_start', doc.payPeriodStart)}`)
      .toArray();
    doc.attemptNumber = prior.length + 1;
    await t.add([toRow(doc)]);
    return doc._id;
  });
}

/** Merge a $set-style patch into the event and rewrite the row. Recomputes the
 *  denormalised query columns from the merged document. */
export async function patchEvent(eventId: string, patch: Partial<UberReconEventDoc>): Promise<void> {
  await withRowLock(`${TABLE}:row:${eventId}`, async () => {
    const t = await openTableOrNull(TABLE);
    if (!t) return;
    const rows = await t.query().where(eq('id', eventId)).limit(1).toArray();
    if (!rows.length) return;
    const doc = fromRow(rows[0].payload_json);
    Object.assign(doc, patch);
    await t.update({
      where: eq('id', eventId),
      values: {
        status:              doc.status,
        residual_amount:     doc.residualAmount ?? null,
        uber_transaction_id: doc.uberTransactionId ?? null,
        payload_json:        packJson(doc),
      },
    });
  });
}

export async function getRecentLocationResiduals(locationCode: string, limit: number): Promise<number[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query()
    .where(`${eq('location_code', locationCode)} AND residual_amount IS NOT NULL AND status IN ('approved','refused')`)
    .toArray();
  return rows
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())
    .slice(0, limit)
    .map(r => r.residual_amount as number);
}

export async function getUberReconHistory(locationCode: string, payPeriodStart: string): Promise<UberReconEventDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query()
    .where(`${eq('location_code', locationCode)} AND ${eq('pay_period_start', payPeriodStart)}`)
    .toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime());
}

export async function listRecentUberRecon(limit: number): Promise<UberReconEventDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
    .slice(0, limit);
}

export async function searchUberRecon(f: {
  location?: string; status?: string; payPeriodStart?: string;
  dateFrom?: string; dateTo?: string; limit?: number;
}): Promise<UberReconEventDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const clauses: string[] = [];
  if (f.status)         clauses.push(eq('status', f.status));
  if (f.payPeriodStart) clauses.push(eq('pay_period_start', f.payPeriodStart));
  const rows = clauses.length
    ? await t.query().where(clauses.join(' AND ')).toArray()
    : await t.query().toArray();
  let docs = rows.map(r => fromRow(r.payload_json));
  if (f.location) {
    const needle = f.location.toLowerCase();
    docs = docs.filter(d => d.locationCode.toLowerCase().includes(needle));
  }
  if (f.dateFrom) { const t0 = new Date(f.dateFrom).getTime(); docs = docs.filter(d => new Date(d.startedAt).getTime() >= t0); }
  if (f.dateTo)   { const t1 = new Date(f.dateTo).getTime();   docs = docs.filter(d => new Date(d.startedAt).getTime() <= t1); }
  docs.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  return docs.slice(0, limit);
}

export async function uberDiffDistributionByLocation(
  sinceIso: string,
): Promise<Array<{ locationCode: string; n: number; mean: number; max: number }>> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query()
    .where(`${eq('status', 'approved')} AND started_at >= ${lit(sinceIso)}`)
    .toArray();
  const agg = new Map<string, { sum: number; n: number; max: number }>();
  for (const r of rows) {
    const doc = fromRow(r.payload_json);
    const diff = (doc.plan as any)?.diffAmount;
    if (typeof diff !== 'number') continue;
    const e = agg.get(doc.locationCode) ?? { sum: 0, n: 0, max: 0 };
    e.sum += diff;
    e.n += 1;
    e.max = Math.max(e.max, Math.abs(diff));
    agg.set(doc.locationCode, e);
  }
  return [...agg.entries()]
    .map(([locationCode, e]) => ({ locationCode, n: e.n, mean: e.sum / e.n, max: e.max }))
    .sort((a, b) => b.max - a.max);
}
