// MongoDB persistence for R365 daily sales data
// Scraper writes here; finance agent reads from here (no browser involved at query time)

import { getDb } from '../db/mongo.js';
import type { R365DailySalesResult } from './types.js';
import { embedR365Rows } from './embeddings.js';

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
 * Level-0 sync: upsert every row into r365_rows keyed by (location + date).
 * Used for full historical backfill — agents query this collection for recent data.
 */
export async function appendR365Rows(rows: R365DailySalesResult['rows']): Promise<void> {
  if (rows.length === 0) return;
  const db = await getDb();
  const col = db.collection('r365_rows');
  const ops = rows.map(r => ({
    updateOne: {
      filter: { location: r.location, date: r.date },
      update: { $set: { ...r, updatedAt: new Date() } },
      upsert: true,
    },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  console.log(`[r365-store] Upserted ${result.upsertedCount} new + ${result.modifiedCount} updated rows`);

  // Embed all rows into Neo4j for semantic search — fire and forget on errors
  embedR365Rows(rows).catch(e => console.warn('[r365-store] embedding error:', e.message));
}

/** Get R365 rows for last N days from the r365_rows collection */
export async function getRecentR365Rows(days = 7): Promise<R365DailySalesResult['rows']> {
  const db = await getDb();
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  // ISO YYYY-MM-DD sorts correctly as a string — no cross-year comparison bugs
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  return db.collection('r365_rows')
    .find({ date: { $gte: cutoffStr } })
    .sort({ date: -1 })
    .toArray() as any;
}

/** Get R365 rows for an explicit date range (YYYY-MM-DD). No day cap. */
export async function getR365RowsInRange(
  startDate: string,
  endDate: string,
): Promise<R365DailySalesResult['rows']> {
  const db = await getDb();
  return db.collection('r365_rows')
    .find({ date: { $gte: startDate, $lte: endDate } })
    .sort({ date: -1 })
    .toArray() as any;
}
