// Per-bakery labor data model.
//
// One Mongo collection per location, named `bakery_<slug>_labor` where slug
// is derived from the location name (e.g. "Bird Road" → "bakery_bird_road_labor").
// Each document is a single Toast TimeEntry — one shift, one row. The Toast
// TimeEntry guid is used as `_id` so re-ingesting the same shift is
// idempotent (a clock-out updates the doc in place).
//
// Why per-bakery collections (vs. a single global collection with a
// `location` index): the user explicitly asked for per-bakery. Practical
// benefits we get for free:
//   - Dropping a single bakery's history is one `db.collection.drop()`
//   - Per-bakery retention/archival policies later
//   - Indexes are smaller and per-store query plans are simpler
//   - No accidental cross-store leakage when querying by location
//
// Cost: 15 collections to manage. We absorb that with the slug helper +
// `forEachLocation` iterator below so callers never hardcode collection names.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { RESTAURANTS } from '../toast/client.js';
import type { ToastTimeEntry } from '../toast/client.js';

// ─── Document shape ───────────────────────────────────────────────────────────

export interface LaborShiftDoc {
  /** Toast TimeEntry guid — also the _id, so re-ingest is idempotent. */
  _id: string;
  /** Toast restaurant external id (the GUID we pass in the header). */
  restaurantGuid: string;
  /** Human-readable location name — kept on the doc as well as implied by the
   *  collection. Defensive: prevents bugs if a doc ever lands in the wrong collection. */
  location: string;

  /** YYYYMMDD as Toast returns it (string). Indexed; the most common filter. */
  businessDate: string;

  /** Clock-in / clock-out timestamps (UTC). outDate is null while the employee is on the clock. */
  inDate:  Date;
  outDate: Date | null;

  /** Paid hours for this shift. Computed by Toast at clock-out. */
  regularHours:  number;
  overtimeHours: number;

  /** Per-shift hourly wage in USD. Toast snapshots this on the entry. */
  hourlyWage: number;

  /** Derived: regularHours × wage + overtimeHours × wage × 1.5. Stored so
   *  aggregations don't have to recompute. */
  laborCost: number;

  /** Refs back to other Toast entities — useful for joining to /labor/v1/employees later. */
  employeeGuid: string;
  jobGuid:      string;
  shiftGuid:    string | null;

  /** Soft-delete + audit flags from Toast. Aggregations should exclude `deleted=true`. */
  deleted:        boolean;
  autoClockedOut: boolean;

  /** Pass-through tip / sales fields — useful for tip-out reporting later. */
  cashSales:                     number;
  nonCashSales:                  number;
  declaredCashTips:              number | null;
  nonCashTips:                   number;
  cashGratuityServiceCharges:    number;
  nonCashGratuityServiceCharges: number;
  tipsWithheld:                  number;

  /** Original break records from Toast. */
  breaks: Array<{ inDate: string; outDate: string | null; paid?: boolean }>;

  /** When our poller wrote/refreshed this doc. */
  fetchedAt: Date;
}

// ─── Naming + iteration ───────────────────────────────────────────────────────

/** Convert a location name to a Mongo-collection-safe slug. Stable across
 *  releases — never change this without a migration. */
export function locationSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** Mongo collection name for a bakery's labor shifts. */
export function laborCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_labor`;
}

/** Async accessor for one bakery's labor collection. */
export async function laborCol(location: string): Promise<Collection<LaborShiftDoc>> {
  return (await getDb()).collection<LaborShiftDoc>(laborCollectionName(location));
}

/** Iterate every known bakery — the canonical list comes from
 *  `RESTAURANTS` in the Toast client so it can never drift. */
export function eachBakeryLocation(): Array<{ name: string; guid: string; collection: string }> {
  return Object.entries(RESTAURANTS).map(([name, guid]) => ({
    name,
    guid,
    collection: laborCollectionName(name),
  }));
}

// ─── Index setup ──────────────────────────────────────────────────────────────

/** Idempotent. Called once at server startup from `ensureIndexes()` in src/db/mongo.ts. */
export async function ensureLaborIndexes(): Promise<void> {
  const db = await getDb();
  for (const bakery of eachBakeryLocation()) {
    const c = db.collection<LaborShiftDoc>(bakery.collection);
    await c.createIndex({ businessDate: 1 });
    await c.createIndex({ businessDate: 1, deleted: 1 });
    await c.createIndex({ outDate: 1 });                                 // currently-clocked-in scans
    await c.createIndex({ employeeGuid: 1, businessDate: -1 });          // per-employee history
  }
  console.log(`[labor] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

// ─── Transform: Toast TimeEntry → our LaborShiftDoc ──────────────────────────

export function shiftFromTimeEntry(
  entry: ToastTimeEntry,
  location: string,
  restaurantGuid: string,
): LaborShiftDoc {
  const regular = Number(entry.regularHours)  || 0;
  const ot      = Number(entry.overtimeHours) || 0;
  const wage    = Number(entry.hourlyWage)    || 0;
  const laborCost = Math.round((regular * wage + ot * wage * 1.5) * 100) / 100;

  return {
    _id:                            entry.guid,
    restaurantGuid,
    location,
    businessDate:                   String(entry.businessDate),
    inDate:                         new Date(entry.inDate),
    outDate:                        entry.outDate ? new Date(entry.outDate) : null,
    regularHours:                   regular,
    overtimeHours:                  ot,
    hourlyWage:                     wage,
    laborCost,
    employeeGuid:                   entry.employeeReference?.guid ?? '',
    jobGuid:                        entry.jobReference?.guid ?? '',
    shiftGuid:                      entry.shiftReference?.guid ?? null,
    deleted:                        Boolean(entry.deleted),
    autoClockedOut:                 Boolean(entry.autoClockedOut),
    cashSales:                      Number(entry.cashSales)                     || 0,
    nonCashSales:                   Number(entry.nonCashSales)                  || 0,
    declaredCashTips:               entry.declaredCashTips != null ? Number(entry.declaredCashTips) : null,
    nonCashTips:                    Number(entry.nonCashTips)                   || 0,
    cashGratuityServiceCharges:     Number(entry.cashGratuityServiceCharges)    || 0,
    nonCashGratuityServiceCharges:  Number(entry.nonCashGratuityServiceCharges) || 0,
    tipsWithheld:                   Number(entry.tipsWithheld)                  || 0,
    breaks:                         Array.isArray(entry.breaks) ? entry.breaks.map(b => ({
                                      inDate: b.inDate, outDate: b.outDate ?? null, paid: b.paid,
                                    })) : [],
    fetchedAt:                      new Date(),
  };
}

// ─── Writes ──────────────────────────────────────────────────────────────────

/** Idempotent bulk upsert into a single bakery's collection. */
export async function upsertShifts(location: string, shifts: LaborShiftDoc[]): Promise<{ upserts: number; modifications: number }> {
  if (shifts.length === 0) return { upserts: 0, modifications: 0 };
  const col = await laborCol(location);
  const ops = shifts.map(s => ({
    replaceOne: {
      filter:      { _id: s._id },
      replacement: s,
      upsert:      true,
    },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  return { upserts: result.upsertedCount, modifications: result.modifiedCount };
}

// ─── Reads / aggregations ────────────────────────────────────────────────────

export interface DailyLaborTotals {
  location:      string;
  businessDate:  string;
  shiftCount:    number;
  regularHours:  number;
  overtimeHours: number;
  laborCost:     number;
  /** Number of shifts still on the clock (outDate null) at query time. */
  liveOnClock:   number;
}

/** Sum labor for a single bakery within a [from..to] inclusive YYYYMMDD range.
 *  Returns one row per businessDate that has any data. */
export async function sumLaborByDay(
  location: string,
  fromBusinessDate: string,
  toBusinessDate:   string,
): Promise<DailyLaborTotals[]> {
  const col = await laborCol(location);
  const rows = await col.aggregate<{
    _id: string;
    shiftCount:    number;
    regularHours:  number;
    overtimeHours: number;
    laborCost:     number;
    liveOnClock:   number;
  }>([
    { $match: { businessDate: { $gte: fromBusinessDate, $lte: toBusinessDate }, deleted: { $ne: true } } },
    {
      $group: {
        _id:           '$businessDate',
        shiftCount:    { $sum: 1 },
        regularHours:  { $sum: '$regularHours' },
        overtimeHours: { $sum: '$overtimeHours' },
        laborCost:     { $sum: '$laborCost' },
        liveOnClock:   { $sum: { $cond: [{ $eq: ['$outDate', null] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ]).toArray();

  return rows.map(r => ({
    location,
    businessDate:  r._id,
    shiftCount:    r.shiftCount,
    regularHours:  Math.round(r.regularHours  * 100) / 100,
    overtimeHours: Math.round(r.overtimeHours * 100) / 100,
    laborCost:     Math.round(r.laborCost     * 100) / 100,
    liveOnClock:   r.liveOnClock,
  }));
}

/** Sum labor across all bakeries for a date range. Returns one row per
 *  (location × date), suitable for joining to revenue per location. */
export async function sumLaborAllBakeriesByDay(
  fromBusinessDate: string,
  toBusinessDate:   string,
): Promise<DailyLaborTotals[]> {
  const out: DailyLaborTotals[] = [];
  for (const b of eachBakeryLocation()) {
    const rows = await sumLaborByDay(b.name, fromBusinessDate, toBusinessDate);
    out.push(...rows);
  }
  return out;
}

/** Currently-clocked-in shifts across one bakery (outDate is null). */
export async function liveShifts(location: string): Promise<LaborShiftDoc[]> {
  const col = await laborCol(location);
  return col.find({ outDate: null, deleted: { $ne: true } }).toArray();
}
