// Per-bakery employee directory. One Mongo collection per bakery, named
// `bakery_<slug>_employees`. Used to join labor-shift `employeeGuid` to a
// human name + job title without re-fetching from Toast on every page render.
//
// Cadence: refreshed once per Toast backfill tick (every 60 min). Employee
// rosters change rarely; daily-or-better is overkill. The `_id` is the
// Toast employee guid so re-ingest is idempotent.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import type { ToastEmployee } from '../toast/client.js';

export interface EmployeeDoc {
  _id:            string;     // Toast employee guid
  restaurantGuid: string;
  location:       string;
  firstName:      string;
  lastName:       string;
  /** "First Last" precomputed for cheap display. */
  fullName:       string;
  email:          string | null;
  /** Job titles this employee can hold at this location (snapshot). */
  jobs:           Array<{ title: string; wageBased: boolean }>;
  fetchedAt:      Date;
}

export function employeesCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_employees`;
}

export async function employeesCol(location: string): Promise<Collection<EmployeeDoc>> {
  return (await getDb()).collection<EmployeeDoc>(employeesCollectionName(location));
}

export async function ensureEmployeesIndexes(): Promise<void> {
  const db = await getDb();
  for (const b of eachBakeryLocation()) {
    const c = db.collection<EmployeeDoc>(employeesCollectionName(b.name));
    await c.createIndex({ lastName: 1, firstName: 1 });
    await c.createIndex({ fullName: 'text' });
  }
  console.log(`[employees] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

export function employeeFromToast(emp: ToastEmployee, location: string, restaurantGuid: string): EmployeeDoc {
  const firstName = (emp.firstName ?? '').trim();
  const lastName  = (emp.lastName  ?? '').trim();
  return {
    _id:            emp.guid,
    restaurantGuid,
    location,
    firstName,
    lastName,
    fullName:       [firstName, lastName].filter(Boolean).join(' '),
    email:          emp.email ?? null,
    jobs:           Array.isArray(emp.jobReferences) ? emp.jobReferences.map(j => ({
                      title:     j.title ?? '',
                      wageBased: Boolean(j.wageBased),
                    })) : [],
    fetchedAt:      new Date(),
  };
}

export async function upsertEmployees(location: string, docs: EmployeeDoc[]): Promise<{ upserts: number; modifications: number }> {
  if (docs.length === 0) return { upserts: 0, modifications: 0 };
  const col = await employeesCol(location);
  const ops = docs.map(d => ({
    replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  return { upserts: result.upsertedCount, modifications: result.modifiedCount };
}

/** Lookup helper used by joins. Returns null when the employee isn't in our roster. */
export async function employeeByGuid(location: string, guid: string): Promise<EmployeeDoc | null> {
  const col = await employeesCol(location);
  return col.findOne({ _id: guid });
}
