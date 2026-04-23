// Toast labor ingest — fetches /labor/v1/timeEntries for each bakery on a
// business date and upserts into per-bakery Mongo collections.
//
// Concurrency: 5 stores at a time (matches the orders ingest concurrency in
// src/toast/ingest.ts so we don't double-stress the Toast token bucket).
//
// Idempotent: repeated calls for the same date safely refresh existing shifts
// (clock-outs land, breaks update, deletions propagate).

import { fetchTimeEntries, RESTAURANTS } from '../toast/client.js';
import { shiftFromTimeEntry, upsertShifts, type LaborShiftDoc } from './labor_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface IngestLocationResult {
  location:     string;
  businessDate: string;
  fetched:      number;
  upserts:      number;
  modifications: number;
  liveOnClock:  number;
  error:        string | null;
}

export async function ingestLocationLabor(
  location: string,
  restaurantGuid: string,
  businessDate: string,
): Promise<IngestLocationResult> {
  try {
    const entries = await fetchTimeEntries(restaurantGuid, businessDate);
    const shifts: LaborShiftDoc[] = entries.map(e => shiftFromTimeEntry(e, location, restaurantGuid));
    const liveOnClock = shifts.filter(s => s.outDate === null && !s.deleted).length;
    const { upserts, modifications } = await upsertShifts(location, shifts);
    return { location, businessDate, fetched: shifts.length, upserts, modifications, liveOnClock, error: null };
  } catch (err: any) {
    return { location, businessDate, fetched: 0, upserts: 0, modifications: 0, liveOnClock: 0, error: err.message ?? String(err) };
  }
}

/** Ingest labor for one businessDate across all 15 bakeries. */
export async function ingestAllBakeriesLabor(businessDate: string): Promise<IngestLocationResult[]> {
  const all = Object.entries(RESTAURANTS);
  const results: IngestLocationResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(([name, guid]) => ingestLocationLabor(name, guid, businessDate)),
    );
    results.push(...batchResults);
  }
  return results;
}

/** Ingest labor for a range of business dates (inclusive). Sequential per
 *  date so we don't blow up Toast token rate limits across 15 stores × N dates.
 *  Pass YYYYMMDD strings or numbers. */
export async function ingestBakeriesLaborRange(
  fromBusinessDate: number | string,
  toBusinessDate:   number | string,
): Promise<{ totalShifts: number; totalErrors: number; perDay: Array<{ date: string; shifts: number; errors: number }> }> {
  const from = Number(fromBusinessDate);
  const to   = Number(toBusinessDate);
  const dates: string[] = [];
  for (let d = from; d <= to; d = nextDay(d)) dates.push(String(d));

  let totalShifts = 0, totalErrors = 0;
  const perDay: Array<{ date: string; shifts: number; errors: number }> = [];
  for (const date of dates) {
    const results = await ingestAllBakeriesLabor(date);
    const dayShifts = results.reduce((s, r) => s + r.fetched, 0);
    const dayErrors = results.filter(r => r.error !== null).length;
    totalShifts += dayShifts;
    totalErrors += dayErrors;
    perDay.push({ date, shifts: dayShifts, errors: dayErrors });
  }
  return { totalShifts, totalErrors, perDay };
}

function nextDay(yyyymmdd: number): number {
  const s = String(yyyymmdd);
  const d = new Date(+s.slice(0,4), +s.slice(4,6) - 1, +s.slice(6,8));
  d.setDate(d.getDate() + 1);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}
