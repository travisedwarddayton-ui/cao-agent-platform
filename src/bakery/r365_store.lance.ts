// LanceDB persistence adapter for R365 daily-sales rows.
//
// Collapses the Mongo per-bakery collections (bakery_<slug>_r365 × ~17) into a
// SINGLE table with a `location` column: bakery_reconciliation_r365_daily.
// Row key = `${location}__${date}`. Dynamic R365 columns (R365DayDoc's
// [k:string]:any catch-all) all live inside payload_json; only the fields we
// filter on are promoted to Arrow columns.

import type { R365DayDoc } from './r365_store.js';
import {
  getTable, openTableOrNull, withRowLock, packJson, parseJson,
  schema, f, eq, lit, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_r365_daily';
const S = schema([
  f.str('id'),
  f.str('location'),
  f.str('date'),
  f.str('status'),
  f.str('updated_at'),
  f.str('payload_json'),
]);

function rid(location: string, date: string): string {
  return `${location}__${date}`;
}

function toRow(r: any, now: Date) {
  const doc = { ...r, _id: rid(r.location, r.date), updatedAt: now };
  return {
    id:           doc._id,
    location:     String(r.location),
    date:         String(r.date),
    status:       r.status ?? '',
    updated_at:   now.toISOString(),
    payload_json: packJson(doc),
  };
}

function fromRow(payload: string): R365DayDoc {
  const doc = parseJson<R365DayDoc>(payload);
  reviveDates(doc, ['updatedAt']);
  return doc;
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

/** Backfill (Mongo→Lance): merge-upsert R365 day rows, preserving updatedAt. */
export async function backfill(rows: any[]): Promise<number> {
  if (!rows.length) return 0;
  const t = await getTable(TABLE, S);
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
    .execute(rows.map(r => toRow(r, r.updatedAt ? new Date(r.updatedAt) : new Date())));
  return rows.length;
}

/** Merge-upsert deduped rows into the single table. Returns per-location counts
 *  (new vs modified) for logging parity with the Mongo bulkWrite path. */
export async function upsertRows(deduped: any[]): Promise<{
  totalUpserts: number;
  totalModifications: number;
  perLocation: Record<string, { upserts: number; modifications: number }>;
}> {
  if (deduped.length === 0) return { totalUpserts: 0, totalModifications: 0, perLocation: {} };
  const t = await getTable(TABLE, S);

  // Existence check for accurate new-vs-modified counts.
  const ids = deduped.map(r => rid(r.location, r.date));
  const existing = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows = await t.query().where(`id IN (${chunk.map(x => lit(x)).join(', ')})`).toArray();
    for (const r of rows) existing.add(r.id as string);
  }

  const now = new Date();
  await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
    .execute(deduped.map(r => toRow(r, now)));

  const perLocation: Record<string, { upserts: number; modifications: number }> = {};
  let totalUpserts = 0, totalModifications = 0;
  for (const r of deduped) {
    const isNew = !existing.has(rid(r.location, r.date));
    const pl = (perLocation[r.location] ??= { upserts: 0, modifications: 0 });
    if (isNew) { pl.upserts++; totalUpserts++; } else { pl.modifications++; totalModifications++; }
  }
  return { totalUpserts, totalModifications, perLocation };
}

export async function getInRange(startDate: string, endDate: string): Promise<R365DayDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().where(`date >= ${lit(startDate)} AND date <= ${lit(endDate)}`).toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

export async function getForLocation(location: string, startDate: string, endDate: string): Promise<R365DayDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query()
    .where(`${eq('location', location)} AND date >= ${lit(startDate)} AND date <= ${lit(endDate)}`)
    .toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** Read-modify-write patch of one (location, date) row. Used by the DSS
 *  commit graph's best-effort "mirror Approved" write. No-op if the row is
 *  absent (mirror is UX-only; the R365 grid is the source of truth). */
export async function patchRow(location: string, date: string, patch: Record<string, any>): Promise<void> {
  const id = rid(location, date);
  await withRowLock(`${TABLE}:${id}`, async () => {
    const t = await openTableOrNull(TABLE);
    if (!t) return;
    const rows = await t.query().where(eq('id', id)).limit(1).toArray();
    if (!rows.length) return;
    const doc: any = fromRow(rows[0].payload_json);
    Object.assign(doc, patch);
    const now = new Date();
    doc.updatedAt = now;
    await t.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll()
      .execute([toRow(doc, now)]);
  });
}

/** Rows whose status is not "Approved" across all locations — replaces the
 *  freshness fan-in over per-bakery collections. */
export async function listNotApproved(): Promise<R365DayDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().where(`status <> 'Approved'`).toArray();
  return rows.map(r => fromRow(r.payload_json));
}

export async function countRows(): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  return t.countRows();
}
