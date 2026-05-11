// Data Quality report persistence — one document per run, latest readable
// in O(1) so the agents don't pay the suite cost on every chat turn.

import { getDb } from '../db/mongo.js';
import { runDataQualitySuite } from './tests.js';
import type { DQReport } from './types.js';

const COLL = 'data_quality_reports';

export async function saveReport(report: DQReport): Promise<void> {
  const db = await getDb();
  await db.collection(COLL).insertOne({ ...report, _id: report.runAt as any });
  // Keep last 50 runs — enough for trend, not enough to grow unboundedly.
  const old = await db.collection(COLL).find().sort({ runAt: -1 }).skip(50).toArray();
  if (old.length) await db.collection(COLL).deleteMany({ _id: { $in: old.map((d: any) => d._id) } });
}

export async function loadLatestReport(): Promise<DQReport | null> {
  const db = await getDb();
  const doc = await db.collection(COLL).find().sort({ runAt: -1 }).limit(1).next();
  if (!doc) return null;
  delete (doc as any)._id;
  return doc as unknown as DQReport;
}

/** Run + persist. Used by the admin endpoint and by the cron. */
export async function refreshReport(windowDays = 30): Promise<DQReport> {
  const report = await runDataQualitySuite(windowDays);
  await saveReport(report);
  return report;
}
