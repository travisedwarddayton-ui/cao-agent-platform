// Cached snapshot of existing R365 Bank Deposits — populated by the
// out-of-band scan LangGraph (uber-r365-bd-scan-graph.ts), consumed by
// the commit graph's gate_existing_bd_in_r365 node and the dashboard's
// ledger-render path.
//
// Why a cache: querying R365 on every dashboard poll + every Approve
// click would mean launching Playwright + logging in repeatedly. The
// cache is one read; the scan graph repopulates it on a 10-minute TTL or
// on an explicit operator "↻ Re-scan R365" click.
//
// Storage backend: LanceDB (CAO/bakery_reconciliation_uber_bd_cache) by
// default, or MongoDB when RECON_STORE=mongo. LanceDB adapter:
// uber-r365-bd-cache.lance.ts.
//
// Single-doc pattern: one cao_agent_platform deployment, one operator,
// one cache. _id='current'.
//
// Closes the R-UBER-7 invariant gap: "8 locations → 8 weekly Uber BDs"
// implies at most one BD per (location, settlement-date). The store-side
// dedupe (gate_ledger_state) covers everything WE created; this cache
// covers BDs Carlos may have created manually outside the automation.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { useLance } from '../db/lance.js';
import * as L from './uber-r365-bd-cache.lance.js';

const COLLECTION    = 'uber_r365_external_bd_cache';
const SINGLE_DOC_ID = 'current';

/** Cache TTL. After this age, the dashboard's first /ledger call kicks
 *  off a fresh scan via the scan graph. The commit graph's gate also
 *  considers the cache stale beyond this window and triggers an inline
 *  scan before deciding. */
export const R365_BD_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface CachedR365BankDeposit {
  bdNumber:        string;        // "BD072305"
  /** R365 Location column as displayed, e.g. "01 - Hollywood". This is
   *  the canonical join key against our store-mapping rows. */
  locationCode:    string;
  /** Date column on the BD — Carlos sets this to the Uber settlement
   *  date per R-UBER-6. ISO YYYY-MM-DD. */
  settlementDate:  string;
  /** Bottom-right Deposit Total on the form, dollars. */
  depositTotal:    number;
  /** Checking account associated with the BD, e.g. "14033 - Quail Roost -1813". */
  checkingAccount: string;
  /** R365 status. Approved BDs block re-runs; Unapproved BDs only warn
   *  (per plan decision #3 — operator may have abandoned a draft). */
  status:          'Approved' | 'Unapproved';
  /** When this row was observed by the scan. */
  observedAt:      Date;
}

export interface R365BdCacheDoc {
  _id:       string;
  scannedAt: Date;
  bds:       CachedR365BankDeposit[];
  /** Optional scan diagnostics — set by write_cache for observability. */
  scanRunId?:      string;
  scanDurationMs?: number;
  scanError?:      string | null;
}

async function col(): Promise<Collection<R365BdCacheDoc>> {
  return (await getDb()).collection<R365BdCacheDoc>(COLLECTION);
}

// ─── Backend-dispatched persistence primitives ───────────────────────────────
async function loadDoc(): Promise<R365BdCacheDoc | null> {
  if (useLance()) return L.readDoc();
  return (await col()).findOne({ _id: SINGLE_DOC_ID });
}
async function persistDoc(doc: R365BdCacheDoc): Promise<void> {
  if (useLance()) return L.writeDoc(doc);
  await (await col()).updateOne(
    { _id: SINGLE_DOC_ID },
    { $set: {
      scannedAt:      doc.scannedAt,
      bds:            doc.bds,
      scanRunId:      doc.scanRunId      ?? undefined,
      scanDurationMs: doc.scanDurationMs ?? undefined,
      scanError:      doc.scanError      ?? null,
    } },
    { upsert: true },
  );
}
async function removeDoc(): Promise<void> {
  if (useLance()) return L.deleteDoc();
  await (await col()).deleteOne({ _id: SINGLE_DOC_ID });
}

export interface R365BdCacheSnapshot {
  scannedAt:  Date;
  ageMs:      number;
  fresh:      boolean;       // ageMs < TTL
  bds:        CachedR365BankDeposit[];
}

/** Read the cache doc + compute freshness. Returns null if the cache has
 *  never been populated (caller's responsibility to fire the scan). */
export async function readR365BdCache(): Promise<R365BdCacheSnapshot | null> {
  const doc = await loadDoc();
  if (!doc) return null;
  const ageMs = Date.now() - new Date(doc.scannedAt).getTime();
  return {
    scannedAt: new Date(doc.scannedAt),
    ageMs,
    fresh:     ageMs < R365_BD_CACHE_TTL_MS,
    bds:       doc.bds,
  };
}

/** Persist a fresh scan result. Replaces the entire bds array — the scan
 *  is authoritative; partial updates would let stale entries linger. */
export async function writeR365BdCache(args: {
  bds:            CachedR365BankDeposit[];
  scanRunId?:     string;
  scanDurationMs?: number;
  scanError?:     string | null;
}): Promise<void> {
  await persistDoc({
    _id:            SINGLE_DOC_ID,
    scannedAt:      new Date(),
    bds:            args.bds,
    scanRunId:      args.scanRunId,
    scanDurationMs: args.scanDurationMs,
    scanError:      args.scanError ?? null,
  });
}

/** Lookup: is there a cached BD for this (locationCode, settlementDate)?
 *
 *  Match policy:
 *    - locationCode exact match (canonical R365 code, e.g. "01 - Hollywood")
 *    - settlementDate exact ISO match (R-UBER-6: BD date = settlement date)
 *    - returns the FIRST match (R-UBER-7 invariant — there should be at most one)
 *
 *  Returns null if nothing matches. Caller distinguishes Approved
 *  vs Unapproved via the .status field. */
export async function findExistingBdForPeriod(
  locationCode:   string,
  settlementDate: string,
): Promise<CachedR365BankDeposit | null> {
  const snapshot = await readR365BdCache();
  if (!snapshot) return null;
  return snapshot.bds.find(
    bd => bd.locationCode === locationCode && bd.settlementDate === settlementDate,
  ) ?? null;
}

/** Invalidate the cache — used after a successful Approve so the next
 *  scan runs fresh. Cheap; the scan graph repopulates on next demand. */
export async function invalidateR365BdCache(): Promise<void> {
  await removeDoc();
}

/** Convenience: enrich an array of ledger-like rows with the existing-BD
 *  information from the cache. Used by the /ledger route handler so the
 *  dashboard gets the data without each row firing its own query. */
export async function enrichRowsWithExistingBd<R extends { locationCode: string; expectedSettlementDate: string | null }>(
  rows: R[],
): Promise<Array<R & { existingBdInR365: CachedR365BankDeposit | null }>> {
  const snapshot = await readR365BdCache();
  const bds = snapshot?.bds ?? [];
  return rows.map(row => {
    const match = row.expectedSettlementDate
      ? bds.find(b => b.locationCode === row.locationCode && b.settlementDate === row.expectedSettlementDate)
      : undefined;
    return { ...row, existingBdInR365: match ?? null };
  });
}
