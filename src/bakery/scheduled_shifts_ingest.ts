// Toast scheduled-shifts ingest. The Toast endpoint takes startDate/endDate
// in ISO 8601 (yyyy-MM-dd), NOT YYYYMMDD businessDate — handled by the
// helpers below.

import { fetchScheduledShifts, RESTAURANTS } from '../toast/client.js';
import { scheduledShiftFromToast, upsertScheduledShifts, type ScheduledShiftDoc } from './scheduled_shifts_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface ScheduledShiftsIngestResult {
  location:      string;
  startDateIso:  string;
  endDateIso:    string;
  fetched:       number;
  upserts:       number;
  modifications: number;
  error:         string | null;
}

/** YYYYMMDD → full ISO 8601 datetime for the Toast /labor/v1/shifts endpoint.
 *  Toast rejects bare YYYY-MM-DD with HTTP 400 — the message demands
 *  "yyyy-MM-dd'T'HH:mm:ss.SSSZ". We pin start to 00:00:00.000 UTC and end
 *  to 23:59:59.999 UTC so a single calendar day fits in [start..end]. */
export function businessDateToIso(yyyymmdd: number | string, boundary: 'start' | 'end' = 'start'): string {
  const s = String(yyyymmdd);
  const datePart = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return boundary === 'start'
    ? `${datePart}T00:00:00.000-0000`
    : `${datePart}T23:59:59.999-0000`;
}

export async function ingestLocationScheduledShifts(
  location: string,
  restaurantGuid: string,
  startDateIso: string,
  endDateIso:   string,
): Promise<ScheduledShiftsIngestResult> {
  try {
    const raw  = await fetchScheduledShifts(restaurantGuid, startDateIso, endDateIso);
    const docs: ScheduledShiftDoc[] = raw.map(s => scheduledShiftFromToast(s, location, restaurantGuid));
    const { upserts, modifications } = await upsertScheduledShifts(location, docs);
    return { location, startDateIso, endDateIso, fetched: docs.length, upserts, modifications, error: null };
  } catch (err: any) {
    return { location, startDateIso, endDateIso, fetched: 0, upserts: 0, modifications: 0, error: err.message ?? String(err) };
  }
}

export async function ingestAllBakeriesScheduledShifts(startDateIso: string, endDateIso: string): Promise<ScheduledShiftsIngestResult[]> {
  const all = Object.entries(RESTAURANTS);
  const out: ScheduledShiftsIngestResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const results = await Promise.all(
      batch.map(([name, guid]) => ingestLocationScheduledShifts(name, guid, startDateIso, endDateIso)),
    );
    out.push(...results);
  }
  return out;
}
