// Per-bakery scheduled-shifts (forecast) collections. One Mongo collection
// per bakery, named `bakery_<slug>_scheduled_shifts`. Distinct from
// `bakery_<slug>_labor` (the *actual* TimeEntry data) — these are the
// schedule the manager built, before anyone clocked in.
//
// Comparing scheduled vs actual gives schedule-variance metrics:
//   "Hollywood scheduled 80h on Saturday, paid 91.84h actual → 15% over"
//
// Cadence: refreshed on both delta (3 min business hours) and backfill
// (60 min) so manager edits land quickly. Idempotent on Toast guid.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import type { ToastScheduledShift } from '../toast/client.js';

export interface ScheduledShiftDoc {
  _id:                    string;   // Toast shift guid
  restaurantGuid:         string;
  location:               string;
  /** YYYYMMDD as a string for filter consistency. */
  businessDate:           string;
  /** Scheduled in/out (UTC). */
  scheduledIn:            Date;
  scheduledOut:           Date;
  /** Computed scheduled hours (before breaks). */
  scheduledHours:         number;
  /** Optional break window (often null when not pre-scheduled). */
  scheduledBreakIn:       Date | null;
  scheduledBreakOut:      Date | null;
  employeeGuid:           string;
  jobGuid:                string;
  deleted:                boolean;
  fetchedAt:              Date;
}

export function scheduledShiftsCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_scheduled_shifts`;
}

export async function scheduledShiftsCol(location: string): Promise<Collection<ScheduledShiftDoc>> {
  return (await getDb()).collection<ScheduledShiftDoc>(scheduledShiftsCollectionName(location));
}

export async function ensureScheduledShiftsIndexes(): Promise<void> {
  const db = await getDb();
  for (const b of eachBakeryLocation()) {
    const c = db.collection<ScheduledShiftDoc>(scheduledShiftsCollectionName(b.name));
    await c.createIndex({ businessDate: 1 });
    await c.createIndex({ businessDate: 1, deleted: 1 });
    await c.createIndex({ scheduledIn: 1 });
    await c.createIndex({ employeeGuid: 1, businessDate: -1 });
    await c.createIndex({ jobGuid: 1, businessDate: -1 });
  }
  console.log(`[scheduled-shifts] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

function deriveBusinessDate(s: ToastScheduledShift): string {
  if (s.businessDate) return String(s.businessDate);
  // Fall back: derive from inDate (Toast normally provides businessDate but be defensive).
  const d = new Date(s.inDate);
  return d.getFullYear().toString().padStart(4, '0') +
         (d.getMonth() + 1).toString().padStart(2, '0') +
         d.getDate().toString().padStart(2, '0');
}

export function scheduledShiftFromToast(s: ToastScheduledShift, location: string, restaurantGuid: string): ScheduledShiftDoc {
  const inD  = new Date(s.inDate);
  const outD = new Date(s.outDate);
  const hours = Math.max(0, (outD.getTime() - inD.getTime()) / 3_600_000);
  return {
    _id:                  s.guid,
    restaurantGuid,
    location,
    businessDate:         deriveBusinessDate(s),
    scheduledIn:          inD,
    scheduledOut:         outD,
    scheduledHours:       Math.round(hours * 100) / 100,
    scheduledBreakIn:     s.scheduledBreakInDate  ? new Date(s.scheduledBreakInDate)  : null,
    scheduledBreakOut:    s.scheduledBreakOutDate ? new Date(s.scheduledBreakOutDate) : null,
    employeeGuid:         s.employee?.guid ?? '',
    jobGuid:              s.jobReference?.guid ?? '',
    deleted:              Boolean(s.deleted),
    fetchedAt:            new Date(),
  };
}

export async function upsertScheduledShifts(location: string, docs: ScheduledShiftDoc[]): Promise<{ upserts: number; modifications: number }> {
  if (docs.length === 0) return { upserts: 0, modifications: 0 };
  const col = await scheduledShiftsCol(location);
  const ops = docs.map(d => ({
    replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  return { upserts: result.upsertedCount, modifications: result.modifiedCount };
}

/** Sum scheduled hours per businessDate for a bakery — pair with sumLaborByDay
 *  to compute schedule variance. */
export async function sumScheduledHoursByDay(
  location: string,
  fromBusinessDate: string,
  toBusinessDate:   string,
): Promise<Array<{ businessDate: string; scheduledHours: number; shifts: number }>> {
  const col = await scheduledShiftsCol(location);
  return col.aggregate<{ businessDate: string; scheduledHours: number; shifts: number }>([
    { $match: { businessDate: { $gte: fromBusinessDate, $lte: toBusinessDate }, deleted: { $ne: true } } },
    {
      $group: {
        _id:            '$businessDate',
        scheduledHours: { $sum: '$scheduledHours' },
        shifts:         { $sum: 1 },
      },
    },
    { $project: { _id: 0, businessDate: '$_id', scheduledHours: 1, shifts: 1 } },
    { $sort: { businessDate: 1 } },
  ]).toArray();
}
