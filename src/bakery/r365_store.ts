// Per-bakery R365 daily-sales collections. One Mongo collection per bakery,
// named `bakery_<slug>_r365`. Each document is one R365 day-row (a single
// "Daily Sales Summary" record for one location on one calendar date).
//
// Source of truth: this module. The legacy global `r365_rows` collection
// is a stale snapshot — it stays in place for archaeology but the scraper
// no longer writes to it.
//
// Why per-bakery: matches the labor/cash/employees/jobs pattern. Each
// bakery's R365 history lives next to its labor + cash history under the
// same naming convention, which is what "colocated common data" means in
// practice — you can look at everything Hollywood with a `db.bakery_hollywood_*`
// glob and not have to filter by location across global collections.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import { useLance } from '../db/lance.js';
import * as L from './r365_store.lance.js';

// Mirrors the row shape produced by R365DailySalesResult['rows']. We keep
// this in sync with what the scraper emits — any new R365 column added to
// the CSV export shows up here as an extra field automatically (we use
// `Record<string, any>` permissively below).
export interface R365DayDoc {
  /** `${location}__${date}` for idempotent upsert. */
  _id:           string;
  location:      string;
  /** ISO YYYY-MM-DD — sorts correctly as a string. */
  date:          string;
  guestCount:    number;
  netSales:      number;
  totalDeposit:  number;
  overShort:     number;
  laborCost:     number;
  laborHours:    number;
  laborPct:      number;
  status:        string;
  name:          string;
  /** Audit fields from R365 — pass through. */
  approvedBy:    string;
  approvedOn:    string;
  completedBy:   string;
  completedOn:   string;
  createdBy:     string;
  createdOn:     string;
  modifiedBy:    string;
  modifiedOn:    string;
  /** When our scraper last wrote/refreshed this doc. */
  updatedAt:     Date;
  /** Catch-all for any future R365 columns we haven't typed yet. */
  [k: string]:   any;
}

export function r365CollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_r365`;
}

export async function r365Col(location: string): Promise<Collection<R365DayDoc>> {
  return (await getDb()).collection<R365DayDoc>(r365CollectionName(location));
}

export async function ensureR365Indexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const db = await getDb();
  for (const b of eachBakeryLocation()) {
    const c = db.collection<R365DayDoc>(r365CollectionName(b.name));
    await c.createIndex({ date: -1 });
    await c.createIndex({ status: 1, date: -1 });
  }
  console.log(`[r365-per-bakery] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

// ─── Writes ──────────────────────────────────────────────────────────────────

/** Fan out a batch of scrape rows into per-bakery collections.
 *  Preserves the legacy dedup rule (when a location appears twice for the same
 *  date — e.g. "Bird Road" alias "Galloway" — keep the row with the highest
 *  netSales). Returns counts per collection. */
export async function upsertR365Rows(rows: any[]): Promise<{
  totalUpserts: number;
  totalModifications: number;
  perLocation: Record<string, { upserts: number; modifications: number }>;
}> {
  if (rows.length === 0) return { totalUpserts: 0, totalModifications: 0, perLocation: {} };

  // Dedup per (location, date), keep highest netSales.
  const best = new Map<string, any>();
  for (const r of rows) {
    if (!r.location || !r.date) continue;
    const key = `${r.location}__${r.date}`;
    const prev = best.get(key);
    if (!prev || (r.netSales ?? 0) > (prev.netSales ?? 0)) best.set(key, r);
  }
  const deduped = [...best.values()];

  if (useLance()) return L.upsertRows(deduped);

  // Group by location → bulkWrite per collection.
  const byLocation: Record<string, any[]> = {};
  for (const r of deduped) {
    (byLocation[r.location] ??= []).push(r);
  }

  const perLocation: Record<string, { upserts: number; modifications: number }> = {};
  let totalUpserts = 0, totalModifications = 0;
  const db = await getDb();

  for (const [location, locRows] of Object.entries(byLocation)) {
    const col = db.collection<R365DayDoc>(r365CollectionName(location));
    const ops = locRows.map(r => ({
      updateOne: {
        filter: { _id: `${r.location}__${r.date}` },
        update: { $set: { ...r, _id: `${r.location}__${r.date}`, updatedAt: new Date() } },
        upsert: true,
      },
    }));
    const result = await col.bulkWrite(ops, { ordered: false });
    perLocation[location] = { upserts: result.upsertedCount, modifications: result.modifiedCount };
    totalUpserts       += result.upsertedCount;
    totalModifications += result.modifiedCount;
  }

  return { totalUpserts, totalModifications, perLocation };
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** Fan-in across all 17 per-bakery collections for a date range (ISO YYYY-MM-DD).
 *
 *  Uses Promise.all so all 17 reads issue concurrently against Mongo —
 *  bottleneck was found 2026-05-09 when Travis reported slow Finance agent
 *  responses. Profiling showed `get_r365_window 7d` taking ~1.5 s on
 *  Madrid→us-east4 RTT (~97 ms × 17 locations sequential). Mongo had plenty
 *  of headroom (31/409 connections used, no slow ops); the latency was
 *  entirely from serial awaits in this loop. With Promise.all this collapses
 *  to one round-trip-time of latency since all 17 connections in the driver
 *  pool can fire in parallel. */
export async function getR365InRange(startDate: string, endDate: string): Promise<R365DayDoc[]> {
  if (useLance()) return L.getInRange(startDate, endDate);
  const db = await getDb();
  const filter = { date: { $gte: startDate, $lte: endDate } };
  const perLocation = await Promise.all(
    eachBakeryLocation().map(b =>
      db.collection<R365DayDoc>(r365CollectionName(b.name))
        .find(filter)
        .sort({ date: -1 })
        .toArray(),
    ),
  );
  const all = perLocation.flat();
  // Sort by date desc to mirror the legacy global query ordering.
  all.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return all;
}

/** Per-bakery read — when you only need one location's history. Cheaper than fan-in. */
export async function getR365ForLocation(
  location: string,
  startDate: string,
  endDate: string,
): Promise<R365DayDoc[]> {
  if (useLance()) return L.getForLocation(location, startDate, endDate);
  const col = await r365Col(location);
  return col.find({ date: { $gte: startDate, $lte: endDate } }).sort({ date: -1 }).toArray();
}

/** Read-modify-write patch of one (location, date) R365 row. Used by the DSS
 *  commit graph's best-effort "mirror Approved" write. No-op if absent. */
export async function patchR365Row(location: string, date: string, patch: Record<string, any>): Promise<void> {
  if (useLance()) return L.patchRow(location, date, patch);
  const col = await r365Col(location);
  await col.updateOne({ _id: `${location}__${date}` }, { $set: { ...patch, updatedAt: new Date() } });
}

/** Rows whose status is not "Approved", across all locations. Replaces the
 *  freshness fan-in over per-bakery collections. */
export async function listR365NotApproved(): Promise<R365DayDoc[]> {
  if (useLance()) return L.listNotApproved();
  const db = await getDb();
  const perLocation = await Promise.all(
    eachBakeryLocation().map(b =>
      db.collection<R365DayDoc>(r365CollectionName(b.name)).find({ status: { $ne: 'Approved' } }).toArray()),
  );
  return perLocation.flat();
}

// ─── One-shot migration from legacy global `r365_rows` ──────────────────────

/** Idempotent. Copies any rows in the legacy global `r365_rows` collection
 *  into the per-bakery collections. Only runs when the per-bakery side is
 *  empty (any non-zero per-bakery total → assume already migrated, skip).
 *  Safe to call on every boot. */
export async function migrateFromGlobalR365(): Promise<{ migrated: number; skipped: boolean; reason?: string }> {
  if (useLance()) {
    // Legacy Mongo→per-bakery migration is a no-op in Lance mode; the one-shot
    // Mongo→Lance backfill is scripts/migrate-recon-to-lance.ts.
    return { migrated: 0, skipped: true, reason: 'lance backend — use scripts/migrate-recon-to-lance.ts' };
  }
  const db = await getDb();

  // Skip when already migrated — sample by checking the largest known store.
  // If any per-bakery collection has data we treat the migration as done; the
  // scraper will keep them current going forward.
  let perBakeryTotal = 0;
  for (const b of eachBakeryLocation()) {
    perBakeryTotal += await db.collection(r365CollectionName(b.name)).estimatedDocumentCount();
    if (perBakeryTotal > 0) break;
  }
  if (perBakeryTotal > 0) {
    return { migrated: 0, skipped: true, reason: 'per-bakery already populated' };
  }

  const legacy = db.collection('r365_rows');
  const legacyCount = await legacy.estimatedDocumentCount();
  if (legacyCount === 0) {
    return { migrated: 0, skipped: true, reason: 'no legacy data to migrate' };
  }

  console.log(`[r365-per-bakery] Migrating ${legacyCount} legacy rows into per-bakery collections...`);
  const cursor = legacy.find({});
  const buffer: any[] = [];
  const FLUSH = 1000;
  let migrated = 0;
  for await (const doc of cursor) {
    buffer.push(doc);
    if (buffer.length >= FLUSH) {
      const r = await upsertR365Rows(buffer);
      migrated += r.totalUpserts + r.totalModifications;
      buffer.length = 0;
    }
  }
  if (buffer.length > 0) {
    const r = await upsertR365Rows(buffer);
    migrated += r.totalUpserts + r.totalModifications;
  }
  console.log(`[r365-per-bakery] Migration complete — ${migrated} rows distributed across per-bakery collections`);
  return { migrated, skipped: false };
}
