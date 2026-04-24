// MongoDB persistence for R365 daily sales data.
//
// Per-bakery is the source of truth — `bakery_<slug>_r365`, written and read
// via src/bakery/r365_store.ts. The legacy global `r365_rows` collection is
// no longer written to; it stays in place as a stale snapshot. The
// `getR365RowsInRange` / `getRecentR365Rows` exports below are kept as a
// thin facade so existing call sites (server.ts, agents/tools.ts,
// reconciliation/*) work unchanged — they now fan in across the per-bakery
// collections instead of hitting the global.

import { getDb } from '../db/mongo.js';
import type { R365DailySalesResult } from './types.js';
import { embedR365Rows } from './embeddings.js';
import { upsertR365Rows, getR365InRange } from '../bakery/r365_store.js';
import { todayIsoEt, dateToBusinessDate } from '../toast/ingest.js';

const COLLECTION = 'r365_daily_sales';

/** Persist a scrape result — one document keyed by reportDate */
export async function saveR365Result(result: R365DailySalesResult): Promise<void> {
  const db = await getDb();
  await db.collection(COLLECTION).updateOne(
    { reportDate: result.reportDate },
    { $set: { ...result, savedAt: new Date() } },
    { upsert: true },
  );
}

/** Read the most recent result */
export async function getLatestR365Result(): Promise<R365DailySalesResult | null> {
  const db = await getDb();
  const doc = await db.collection(COLLECTION)
    .findOne({}, { sort: { savedAt: -1 } });
  if (!doc) return null;
  const { _id, savedAt, ...rest } = doc as any;
  return rest as R365DailySalesResult;
}

/**
 * Persist a batch of R365 day-rows into per-bakery collections.
 * Dedup logic (keep highest-netSales when a location appears twice for the
 * same date, e.g. "Bird Road" alias "Galloway") lives inside upsertR365Rows.
 * Embeddings are still fanned out to Neo4j for semantic search.
 */
export async function appendR365Rows(rows: R365DailySalesResult['rows']): Promise<void> {
  if (rows.length === 0) return;
  const result = await upsertR365Rows(rows);
  const totalLocations = Object.keys(result.perLocation).length;
  console.log(`[r365-store] Upserted ${result.totalUpserts} new + ${result.totalModifications} updated rows across ${totalLocations} per-bakery collections`);
  embedR365Rows(rows).catch(e => console.warn('[r365-store] embedding error:', e.message));
}

/** Get R365 rows for last N days. Fans in across all 15 per-bakery collections. */
export async function getRecentR365Rows(days = 7): Promise<R365DailySalesResult['rows']> {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const cutoffYmd = String(dateToBusinessDate(cutoff));
  const cutoffStr = `${cutoffYmd.slice(0, 4)}-${cutoffYmd.slice(4, 6)}-${cutoffYmd.slice(6, 8)}`;
  const todayStr  = todayIsoEt();
  return (await getR365InRange(cutoffStr, todayStr)) as any;
}

/** Get R365 rows for an explicit date range (YYYY-MM-DD). No day cap. */
export async function getR365RowsInRange(
  startDate: string,
  endDate: string,
): Promise<R365DailySalesResult['rows']> {
  return (await getR365InRange(startDate, endDate)) as any;
}
