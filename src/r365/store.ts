// MongoDB persistence for R365 daily sales data
// Scraper writes here; finance agent reads from here (no browser involved at query time)

import { getDb } from '../db/mongo.js';
import type { R365DailySalesResult } from './types.js';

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
