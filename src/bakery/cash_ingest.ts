// Toast cash drawer entries ingest — fetches /cashmgmt/v1/entries per bakery
// per business date and upserts into per-bakery Mongo collections.

import { fetchCashEntries, RESTAURANTS } from '../toast/client.js';
import { cashFromToast, upsertCashEntries, type CashEntryDoc } from './cash_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface CashIngestResult {
  location:      string;
  businessDate:  string;
  fetched:       number;
  upserts:       number;
  modifications: number;
  error:         string | null;
}

export async function ingestLocationCash(
  location: string,
  restaurantGuid: string,
  businessDate: string,
): Promise<CashIngestResult> {
  try {
    const raw  = await fetchCashEntries(restaurantGuid, businessDate);
    const docs: CashEntryDoc[] = raw.map(e => cashFromToast(e, location, restaurantGuid, businessDate));
    const { upserts, modifications } = await upsertCashEntries(location, docs);
    return { location, businessDate, fetched: docs.length, upserts, modifications, error: null };
  } catch (err: any) {
    return { location, businessDate, fetched: 0, upserts: 0, modifications: 0, error: err.message ?? String(err) };
  }
}

export async function ingestAllBakeriesCash(businessDate: string): Promise<CashIngestResult[]> {
  const all = Object.entries(RESTAURANTS);
  const out: CashIngestResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const results = await Promise.all(
      batch.map(([name, guid]) => ingestLocationCash(name, guid, businessDate)),
    );
    out.push(...results);
  }
  return out;
}

export async function ingestBakeriesCashRange(
  fromBusinessDate: number | string,
  toBusinessDate:   number | string,
): Promise<{ totalEntries: number; totalErrors: number; perDay: Array<{ date: string; entries: number; errors: number }> }> {
  const from = Number(fromBusinessDate);
  const to   = Number(toBusinessDate);
  const dates: string[] = [];
  for (let d = from; d <= to; d = nextDay(d)) dates.push(String(d));

  let totalEntries = 0, totalErrors = 0;
  const perDay: Array<{ date: string; entries: number; errors: number }> = [];
  for (const date of dates) {
    const results = await ingestAllBakeriesCash(date);
    const entries = results.reduce((s, r) => s + r.fetched, 0);
    const errors  = results.filter(r => r.error !== null).length;
    totalEntries += entries;
    totalErrors  += errors;
    perDay.push({ date, entries, errors });
  }
  return { totalEntries, totalErrors, perDay };
}

function nextDay(yyyymmdd: number): number {
  const s = String(yyyymmdd);
  const d = new Date(+s.slice(0,4), +s.slice(4,6) - 1, +s.slice(6,8));
  d.setDate(d.getDate() + 1);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}
