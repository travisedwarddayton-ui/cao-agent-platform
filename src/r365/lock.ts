// Process-level mutex for R365 Playwright work.
//
// Origin: 2026-05-13 16:40 UTC Islamorada incident. The /approve POST and
// the bakery-poller's R365 CSV export were driving R365 simultaneously
// through two independent Playwright sessions, both authenticating as the
// same R365 user. The approve flow's grid load race-lost against the
// poller's CSV export — its GridSourceRequest never produced a body the
// route handler captured, leaving guidMap empty. The handler refused
// with reasonCode='no_dss_row' even though R365 had the row (audit table
// + R365's own modifiedOn confirmed zero writes).
//
// `getDSSFormUrls` was hardened separately (event-driven observer, typed
// DssGridUnavailable on hard timeout). This mutex eliminates the
// contention at the source: only one TOP-LEVEL R365 Playwright session
// runs at a time within a process. The two fixes are complementary — the
// lock removes the race, the typed error makes the failure mode loud if
// the race ever re-appears (e.g. across Cloud Run instances).
//
// ── Re-entrancy ────────────────────────────────────────────────────────
// SUPPORTED via AsyncLocalStorage. The DSS commit graph's auto_unapprove
// node calls probeUnapprove() from inside an already-locked /approve
// handler — without re-entrancy that would deadlock (inner withR365Lock
// queues behind the outer, which is itself awaiting the inner).
//
// Re-entry rule: if the current async context is ALREADY inside a lock
// holder, the inner acquire is a no-op — fn() runs immediately and the
// returned release is a no-op. This preserves correctness because the
// outer holder is the same logical R365 worker that "owns" the session;
// nested calls aren't a new caller, they're sub-steps of the same one.
//
// ── Scope ──────────────────────────────────────────────────────────────
// Process-wide. A multi-instance Cloud Run deployment would still race
// across instances; deliberately not building a Mongo-backed distributed
// lock until we observe that failure mode. The current service runs
// concentrated on one instance for R365 work.
//
// ── Diagnostic logging ─────────────────────────────────────────────────
// Every acquire/release prints with a sequence number, wait time, and
// hold time. Re-entrant acquires print `[r365-lock] re-entrant` so we
// can spot accidental nesting at review time.

import { AsyncLocalStorage } from 'node:async_hooks';

const lockContext = new AsyncLocalStorage<{ outerSeq: number; outerReason: string }>();

let lockChain: Promise<void> = Promise.resolve();
let inFlight: { seq: number; reason: string; acquiredAt: number } | null = null;
let lockSeq = 0;

/** Diagnostic snapshot. `null` when the lock is free. */
export function r365LockStatus(): { inFlight: { seq: number; reason: string; heldMs: number } | null } {
  return {
    inFlight: inFlight
      ? { seq: inFlight.seq, reason: inFlight.reason, heldMs: Date.now() - inFlight.acquiredAt }
      : null,
  };
}

/**
 * Acquire the R365 mutex, run `fn`, release on completion (success or
 * throw). The lock release is in a `finally` so a thrown `fn` does not
 * leak the lock.
 *
 * `reason` lands verbatim in the queue/acquire/release log lines. Use a
 * specific string ("approve 2026-05-12 [Islamorada]") — generic reasons
 * are useless when diagnosing a hang.
 *
 * No timeout — if `fn` hangs, the lock is held until process restart.
 * That is intentional: forcing a timeout release while the hung session
 * is still driving R365 would reintroduce the very race this prevents.
 * If `fn` can hang, give it its own internal deadline that terminates
 * the inner work cleanly.
 */
export async function withR365Lock<T>(reason: string, fn: () => Promise<T>): Promise<T> {
  const outer = lockContext.getStore();
  if (outer) {
    // Re-entrant — already inside a holder in this async context. Skip
    // the queue + acquire entirely; run inline. Logged so we can audit
    // nesting at review time.
    console.log(`[r365-lock] re-entrant: ${reason} (inside #${outer.outerSeq}: ${outer.outerReason})`);
    return await fn();
  }

  // Acquire chain (top-level holder).
  const myTurn = lockChain;
  let chainRelease!: () => void;
  lockChain = new Promise<void>((r) => { chainRelease = r; });

  const seq = ++lockSeq;
  const queuedAt = Date.now();
  const headStatus = inFlight ? ` (waiting on #${inFlight.seq}: ${inFlight.reason})` : '';
  console.log(`[r365-lock] queued #${seq}: ${reason}${headStatus}`);

  await myTurn;

  const acquiredAt = Date.now();
  inFlight = { seq, reason, acquiredAt };
  console.log(`[r365-lock] acquired #${seq}: ${reason} waitedMs=${acquiredAt - queuedAt}`);

  try {
    // Scope the AsyncLocalStorage store exactly to fn's execution. Using
    // `.run(store, fn)` (not `.enterWith`) means the store is clean by the
    // time we return — no leakage to siblings or to whatever runs after.
    return await lockContext.run({ outerSeq: seq, outerReason: reason }, () => fn());
  } finally {
    const heldMs = Date.now() - acquiredAt;
    inFlight = null;
    console.log(`[r365-lock] released #${seq}: ${reason} heldMs=${heldMs}`);
    chainRelease();
  }
}

/**
 * Manual acquire/release variant. Use this when the structured `withR365Lock`
 * wrapper isn't expressible — specifically `async function*` generators that
 * `yield` while driving R365 (e.g. `runDSSWorkflow`'s SSE stream).
 *
 *   const release = await acquireR365Lock('runDSSWorkflow ...');
 *   try {
 *     // R365 work, including yields to the generator's caller
 *   } finally {
 *     release();          // releasing twice is a no-op
 *   }
 *
 * Forgetting `release()` leaks the lock until the next process restart. The
 * `try/finally` is mandatory — if you can use `withR365Lock` (no yields
 * across the R365 region), use it; this is the escape hatch.
 *
 * Re-entrancy: if the current async context is ALREADY inside a
 * `withR365Lock` holder, this is a no-op (returns a noop release fn).
 * The outer holder owns the actual release. This matches the asymmetric
 * design — `withR365Lock` is the canonical entry; `acquireR365Lock` is
 * the escape hatch for generators. Nesting `acquireR365Lock` inside
 * another `acquireR365Lock` is NOT detected (audit: no callers do this;
 * if needed in future, refactor that caller to withR365Lock).
 */
export async function acquireR365Lock(reason: string): Promise<() => void> {
  const outer = lockContext.getStore();
  if (outer) {
    console.log(`[r365-lock] re-entrant acquire: ${reason} (inside #${outer.outerSeq}: ${outer.outerReason})`);
    return () => { /* no-op — outer withR365Lock holder owns the real release */ };
  }

  const myTurn = lockChain;
  let chainRelease!: () => void;
  lockChain = new Promise<void>((r) => { chainRelease = r; });

  const seq = ++lockSeq;
  const queuedAt = Date.now();
  const headStatus = inFlight ? ` (waiting on #${inFlight.seq}: ${inFlight.reason})` : '';
  console.log(`[r365-lock] queued #${seq}: ${reason}${headStatus}`);

  await myTurn;

  const acquiredAt = Date.now();
  inFlight = { seq, reason, acquiredAt };
  console.log(`[r365-lock] acquired #${seq}: ${reason} waitedMs=${acquiredAt - queuedAt}`);

  let released = false;
  return () => {
    if (released) return;          // idempotent — double-release is a no-op
    released = true;
    const heldMs = Date.now() - acquiredAt;
    inFlight = null;
    console.log(`[r365-lock] released #${seq}: ${reason} heldMs=${heldMs}`);
    chainRelease();
  };
}
