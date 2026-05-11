// Per-bakery cash drawer entries. One Mongo collection per bakery, named
// `bakery_<slug>_cash_entries`. Each document is a single Toast cash
// management entry (CLOSE_OUT_OVERAGE, CASH_COLLECTED, PAID_OUT, etc.) —
// the records that drive Expected Deposit calculations.
//
// Why store these (the DSS reconciliation flow already calls Toast fresh):
//   - Audit trail across deposit cycles
//   - Same-day historical comparisons without re-paying API cost
//   - Foundation for an "anomalies in cash flow" agent later (large
//     unexplained over/short, frequent paid-outs, etc.)
//
// Cadence: refreshed in both Toast-delta (3 min, business hours) and
// Toast-backfill (60 min, last 7 days) loops alongside labor. Idempotent
// upsert keyed on Toast guid.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import type { ToastCashEntry } from '../toast/client.js';

export interface CashEntryDoc {
  _id:             string;     // Toast cash entry guid
  restaurantGuid:  string;
  location:        string;
  businessDate:    string;     // YYYYMMDD (string for filter consistency with labor)
  /** Wall-clock time the entry occurred. Null when Toast didn't supply one. */
  date:            Date | null;
  /** CLOSE_OUT_OVERAGE | CLOSE_OUT_SHORTAGE | CASH_COLLECTED | PAID_IN | PAID_OUT | OUT_DEPOSIT | STARTING_BANK | ... */
  type:            string;
  /** Signed amount in USD (negatives for shortages / paid-outs). */
  amount:          number;
  /** True for no-sale drawer pops. */
  noSale:          boolean;
  /** Optional reason name + guid (paid-out reasons, etc.). */
  reasonName:      string | null;
  reasonGuid:      string | null;
  cashDrawerGuid:  string | null;
  employeeGuid:    string | null;
  fetchedAt:       Date;
}

export function cashCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_cash_entries`;
}

export async function cashCol(location: string): Promise<Collection<CashEntryDoc>> {
  return (await getDb()).collection<CashEntryDoc>(cashCollectionName(location));
}

export async function ensureCashIndexes(): Promise<void> {
  const db = await getDb();
  for (const b of eachBakeryLocation()) {
    const c = db.collection<CashEntryDoc>(cashCollectionName(b.name));
    await c.createIndex({ businessDate: 1 });
    await c.createIndex({ businessDate: 1, type: 1 });
    await c.createIndex({ date: 1 });
    await c.createIndex({ employeeGuid: 1, businessDate: -1 });
  }
  console.log(`[cash-entries] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

export function cashFromToast(
  e: ToastCashEntry,
  location: string,
  restaurantGuid: string,
  /** YYYYMMDD — Toast's /cashmgmt/v1/entries response does NOT echo
   *  businessDate back on each entry, so the ingester must pass the
   *  query param it used. Without this, every entry was stored with
   *  businessDate = String(undefined) = "undefined" and became
   *  un-queryable by date — the bug found by the data-quality audit
   *  on 2026-05-09. */
  businessDate: string,
): CashEntryDoc {
  return {
    _id:             e.guid,
    restaurantGuid,
    location,
    // Prefer the function arg (Toast query param). Fall back to e.businessDate
    // if it happens to be present (defensive for any future API change).
    businessDate:    e.businessDate != null ? String(e.businessDate) : businessDate,
    date:            e.date ? new Date(e.date) : null,
    type:            String(e.type ?? ''),
    amount:          Number(e.amount) || 0,
    noSale:          Boolean(e.noSale),
    reasonName:      e.reason?.name ?? null,
    reasonGuid:      e.reason?.guid ?? null,
    cashDrawerGuid:  e.cashDrawer?.guid ?? null,
    employeeGuid:    e.employee?.guid ?? null,
    fetchedAt:       new Date(),
  };
}

export async function upsertCashEntries(location: string, docs: CashEntryDoc[]): Promise<{ upserts: number; modifications: number }> {
  if (docs.length === 0) return { upserts: 0, modifications: 0 };
  const col = await cashCol(location);
  const ops = docs.map(d => ({
    replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
  }));
  const result = await col.bulkWrite(ops, { ordered: false });
  return { upserts: result.upsertedCount, modifications: result.modifiedCount };
}

/** Sum cash flow per type for one bakery within a date range — used by
 *  audit views and the reconciliation queue summary. */
export async function sumCashByType(
  location: string,
  fromBusinessDate: string,
  toBusinessDate:   string,
): Promise<Array<{ type: string; total: number; count: number }>> {
  const col = await cashCol(location);
  return col.aggregate<{ type: string; total: number; count: number }>([
    { $match: { businessDate: { $gte: fromBusinessDate, $lte: toBusinessDate } } },
    { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
    { $project: { _id: 0, type: '$_id', total: 1, count: 1 } },
    { $sort: { total: -1 } },
  ]).toArray();
}
