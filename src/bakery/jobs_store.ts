// Per-bakery job-title catalog. One Mongo collection per bakery, named
// `bakery_<slug>_jobs`. Each doc is a Toast RestaurantJob (Cashier, Baker,
// Manager, …). Used to translate `jobReference.guid` on labor shifts into
// a human role for labor-by-role analytics.
//
// Idempotent on Toast guid. Refreshed on the backfill tier (60 min).

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import type { ToastJob } from '../toast/client.js';

export interface JobDoc {
  _id:            string;     // Toast job guid
  restaurantGuid: string;
  location:       string;
  title:          string;
  wageBased:      boolean;
  defaultWage:    number | null;
  tipped:         boolean;
  exemptFromBreakAttestation: boolean;
  deleted:        boolean;
  fetchedAt:      Date;
}

export function jobsCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_jobs`;
}

export async function jobsCol(location: string): Promise<Collection<JobDoc>> {
  return (await getDb()).collection<JobDoc>(jobsCollectionName(location));
}

export async function ensureJobsIndexes(): Promise<void> {
  const db = await getDb();
  for (const b of eachBakeryLocation()) {
    const c = db.collection<JobDoc>(jobsCollectionName(b.name));
    await c.createIndex({ title: 1 });
    await c.createIndex({ deleted: 1, title: 1 });
  }
  console.log(`[jobs] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

export function jobFromToast(j: ToastJob, location: string, restaurantGuid: string): JobDoc {
  return {
    _id:            j.guid,
    restaurantGuid,
    location,
    title:          (j.title ?? '').trim(),
    wageBased:      Boolean(j.wageBased),
    defaultWage:    j.defaultWage != null ? Number(j.defaultWage) : null,
    tipped:         Boolean(j.tipped),
    exemptFromBreakAttestation: Boolean(j.exemptFromBreakAttestation),
    deleted:        Boolean(j.deleted),
    fetchedAt:      new Date(),
  };
}

export async function upsertJobs(location: string, docs: JobDoc[]): Promise<{ upserts: number; modifications: number }> {
  if (docs.length === 0) return { upserts: 0, modifications: 0 };
  const col = await jobsCol(location);
  const ops = docs.map(d => ({
    replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  return { upserts: result.upsertedCount, modifications: result.modifiedCount };
}

/** Lookup helper used when joining labor shifts to job titles. */
export async function jobByGuid(location: string, guid: string): Promise<JobDoc | null> {
  const col = await jobsCol(location);
  return col.findOne({ _id: guid });
}
