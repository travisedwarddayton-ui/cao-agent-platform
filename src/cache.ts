// Dual-layer TTL cache shared by the Express server (dashboard tiles) and the
// agent tool executor (Toast/R365/compliance reads).
//
// Layer 1: in-process Map for sub-millisecond hot reads.
// Layer 2: MongoDB agent_snapshots collection — survives restarts and Cloud Run
//          cold starts. Warmed from MongoDB on server startup.
//
// Tools that hit deterministic, poll-fed sources (Toast every 3min, R365 every
// 60min, compliance every 60min) wrap their executors in cacheGet/cacheSet
// keyed on input args, with TTLs aligned to the upstream poll cadence — so the
// agent's first parallel tool batch in a chat turn becomes mostly cache hits.

import { snapshotSet } from './db/mongo.js';

interface CacheEntry { data: any; expires: number; }

const _cache = new Map<string, CacheEntry>();

export function cacheGet(key: string): any | null {
  const e = _cache.get(key);
  return e && Date.now() < e.expires ? e.data : null;
}

export function cacheSet(key: string, data: any, ttlMs: number): void {
  _cache.set(key, { data, expires: Date.now() + ttlMs });
  snapshotSet(key, data, ttlMs).catch(() => {}); // persist async — never blocks
}

/** Drop all in-process cache entries whose key starts with the given prefix.
 *  Wire from the bakery poller after Toast / R365 deltas land so caches refresh
 *  on the next read instead of waiting for TTL. (Mongo layer 2 lazily expires.) */
export function cacheInvalidate(prefix: string): number {
  let n = 0;
  for (const k of _cache.keys()) {
    if (k.startsWith(prefix)) { _cache.delete(k); n++; }
  }
  return n;
}

/** Used by server.ts startup to pre-warm layer-1 from layer-2 snapshots. */
export function cachePrime(key: string, data: any, ttlMs: number): void {
  _cache.set(key, { data, expires: Date.now() + ttlMs });
}

/** TTL constants aligned with the bakery poller cadence. */
export const TTL = {
  TOAST_3MIN:       3  * 60 * 1000,   // matches TOAST_DELTA_INTERVAL_MS
  R365_60MIN:      60  * 60 * 1000,   // matches R365 import cadence
  RECON_5MIN:       5  * 60 * 1000,   // mixed source, conservative
  COMPLIANCE_60MIN: 60 * 60 * 1000,   // matches compliance poller cadence
  BAKERY_INFO_30MIN: 30 * 60 * 1000,  // location metadata, rarely changes
} as const;
