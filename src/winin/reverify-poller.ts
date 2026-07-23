// Winin stuck-pending re-verify sweep (plan P2.1 / gap G4 / WININ-002).
//
// The deposit-ingest graph verifies the customer ONCE at ingest. If that verify
// could not complete — sidecar cold, driver == NotImplementedDriver (WININ_LIVE
// unset), or a fail-closed IWCS search — the row lands as status='pending' with
// wallet.customer=null and NOTHING re-attempts it: poller.ts is unread-gated,
// executor.ts is approved-only, and reconcile only flips pending→executed if the
// deposit was ALREADY posted in IWCS. So the proposal is stuck forever unless a
// human clicks Approve. That is the 9 stuck deposits Carlos saw as "phone not in
// IWCS" on the 2026-07-22 call (they ARE in IWCS — the verify just never
// re-ran). See docs/WININ_ROOT_CAUSE_AND_PLAN_20260722.md §Error B / P2.1.
//
// This sweep re-runs the SAME verification and re-disposes through the SAME
// canonical path (submitProposal → computeMatch → auto-approve/reject/hold), so
// a now-reachable customer gets approved and moves into the normal gated
// executor. It moves NO money itself.
//
// Safety design (mirrors src/winin/poller.ts):
//   • Live-gated: skips entirely unless WININ_LIVE==='true'. Running against the
//     NotImplementedDriver is what created the stuck rows — re-running it would
//     just churn. The sidecar must be warm.
//   • Bounded attempts: each attempt appends a 'reverify_attempt' audit row; a
//     row over WININ_REVERIFY_MAX_ATTEMPTS is left alone (no infinite churn on a
//     genuinely-absent or compliance-blocked customer).
//   • Single-flight per tick; pure-functional core (runReverifySweepOnce) is
//     unit-testable via injected deps — no Mongo/sidecar needed in tests.
//   • Only touches status='pending' AND wallet.customer==null. It never
//     re-decides an already-approved/rejected/executed row.
//
// RE-VERIFY + HOLD (2026-07-23, user directive "dont do 'recovery'"): these rows
// are days-old; the customers DO exist in IWCS (verified live — the "phone not
// found" was a false negative from a verify that never completed), but an
// employee has very likely already posted them manually. So the sweep RESOLVES
// the lookup (records the real wallet + recomputed match so the row stops showing
// "phone not in IWCS") and HOLDS at status='pending' for a human to approve. It
// does NOT auto-approve/auto-post — auto-recovering a stale backlog would
// recreate the exact WININ-001 double-credit. Auto-disposition is only ever for
// fresh, same-day ingest, never this backlog.

import type { WalletReceipt } from './iwcs-driver.js';
import { verifyCustomerWithSelfHeal, shouldRetryIwcsCall } from './iwcs-driver.js';
import { retryWithBackoff } from './retry.js';
import { listProposals, computeMatch } from './store.js';
import type { WininDepositDoc, WininWalletLookup } from './store.js';
import { updateTransactionFields, appendTransactionAudit } from './customer-store.js';

const INTERVAL_MS   = Number(process.env.WININ_REVERIFY_INTERVAL_MS) || 300_000; // 5 min
const BATCH_LIMIT   = Number(process.env.WININ_REVERIFY_BATCH_LIMIT) || 25;
const MAX_ATTEMPTS  = Number(process.env.WININ_REVERIFY_MAX_ATTEMPTS) || 6;
const FIRST_RUN_DELAY_MS = 45_000;   // let ingest + session warm first

let _timer:      NodeJS.Timeout | null = null;
let _inFlight:   Promise<ReverifySweepResult> | null = null;
let _lastResult: ReverifySweepResult | null = null;

export interface ReverifySweepResult {
  startedAt:     string;
  finishedAt:    string;
  scanned:       number;   // stuck rows examined this tick
  resolvedHeld:  number;   // customer resolved → wallet/match recorded, HELD at pending
  stillPending:  number;   // verify failed / not found / still unverified
  cappedSkipped: number;   // over the attempt cap — left alone
  skipped:       null | 'not_live' | 'previous_in_flight';
  errorMessage:  string | null;
}

/** Injection seam — defaults wire the real store + sidecar. Tests pass fakes so
 *  the sweep logic is exercised with no Mongo/IWCS. */
export interface ReverifyDeps {
  isLive():                          boolean;
  listStuck(limit: number):          Promise<WininDepositDoc[]>;
  attemptsOf(doc: WininDepositDoc):  number;
  verify(phone: string):             Promise<WalletReceipt | null>;
  /** Record the resolved wallet + recomputed match on the row and HOLD it at
   *  status='pending' for manual approval. Never approves/posts. */
  holdResolved(doc: WininDepositDoc, receipt: WalletReceipt): Promise<void>;
  recordAttempt(doc: WininDepositDoc, note: string): Promise<void>;
}

/** Count prior re-verify attempts recorded on a proposal's audit trail. */
export function reverifyAttemptCount(doc: WininDepositDoc): number {
  const audit = Array.isArray((doc as any).audit) ? (doc as any).audit : [];
  return audit.filter((e: any) => e && e.reasonCode === 'reverify_attempt').length;
}

export function defaultReverifyDeps(): ReverifyDeps {
  return {
    isLive: () => process.env.WININ_LIVE === 'true',

    // Stuck = pending AND the verify never landed a customer. wallet.customer
    // is null both for "sidecar was down" and for a fail-closed search; both
    // are re-attemptable. An already-verified pending row (rare) is left alone.
    listStuck: async (limit) => {
      const rows = await listProposals({ status: ['pending'], limit });
      return rows.filter((d) => d.wallet == null || d.wallet.customer == null);
    },

    attemptsOf: reverifyAttemptCount,

    // Same self-healing verify the ingest graph uses. shouldRetryIwcsCall
    // fast-fails on the AuthFailureLatch so a tripped sidecar doesn't burn 90s.
    verify: (phone) =>
      retryWithBackoff(() => verifyCustomerWithSelfHeal(phone), {
        attempts: 3, backoffMs: 500, backoffFactor: 2.5,
        label: `reverify_sweep ${phone}`, shouldRetry: shouldRetryIwcsCall,
      }),

    // RE-VERIFY + HOLD: record the now-resolved wallet + recomputed match on the
    // row, but leave status='pending' for a human to approve. We deliberately do
    // NOT call submitProposal (which would auto-approve on a match → the executor
    // would post → a double on a deposit an employee likely already handled). The
    // requireStatus:'pending' guard makes this a no-op if the row already moved.
    holdResolved: async (doc, receipt) => {
      const wallet: WininWalletLookup = {
        phone:      doc.extracted.phone,
        customer:   receipt.customer,
        balance:    receipt.balance,
        // A customer that was READ but is only compliance-blocked stays
        // conclusive; customer==null is filtered out before we get here.
        verified:   !(receipt.customer === null && receipt.complianceBlock != null),
        lookedUpAt: new Date(),
      };
      const match = computeMatch(doc.extracted, wallet);
      await updateTransactionFields(doc._id, { wallet, match }, {
        requireStatus: 'pending',
        audit: {
          at:         new Date(),
          by:         'system',
          fromStatus: 'pending',
          toStatus:   'pending',
          reasonCode: 'reverify_resolved_held',
          note:       `re-verified: customer='${receipt.customer}' EXISTS in IWCS, ` +
                      `match=${match.overall} — HELD at pending for manual approval ` +
                      `(no auto-post: this deposit may already be posted manually).`,
        },
      });
    },

    recordAttempt: async (doc, note) => {
      await appendTransactionAudit(doc._id, {
        at:         new Date(),
        by:         'system',
        fromStatus: 'pending',
        toStatus:   'pending',
        reasonCode: 'reverify_attempt',
        note,
      });
    },
  };
}

/** One sweep: re-verify stuck pending rows and re-dispose the now-reachable ones.
 *  Always resolves; never throws (the setInterval wrapper relies on this). */
export async function runReverifySweepOnce(
  deps: ReverifyDeps = defaultReverifyDeps(),
): Promise<ReverifySweepResult> {
  const startedAt = new Date().toISOString();
  const done = (patch: Partial<ReverifySweepResult>): ReverifySweepResult => ({
    startedAt, finishedAt: new Date().toISOString(),
    scanned: 0, resolvedHeld: 0,
    stillPending: 0, cappedSkipped: 0, skipped: null, errorMessage: null,
    ...patch,
  });

  try {
    // Never run against the NotImplementedDriver — that just churns attempts.
    if (!deps.isLive()) return done({ skipped: 'not_live' });

    const stuck = await deps.listStuck(BATCH_LIMIT);
    let scanned = 0, resolvedHeld = 0, stillPending = 0, cappedSkipped = 0;

    for (const doc of stuck) {
      scanned++;

      if (deps.attemptsOf(doc) >= MAX_ATTEMPTS) { cappedSkipped++; continue; }

      let receipt: WalletReceipt | null = null;
      try {
        receipt = await deps.verify(doc.extracted.phone);
      } catch {
        receipt = null;   // verify threw after its own retries — treat as no-progress
      }

      // No conclusive read (sidecar failed, or still not found / ambiguous).
      // Record a bounded attempt and leave it pending for the next tick.
      if (!receipt || receipt.customer == null) {
        await deps.recordAttempt(doc, receipt
          ? 'reverify: customer still not resolved (not found / ambiguous / compliance)'
          : 'reverify: verify failed after retries');
        stillPending++;
        continue;
      }

      // Conclusive read — record the resolved wallet/match and HOLD at pending.
      // Never auto-approve/post (see the RE-VERIFY + HOLD header).
      await deps.holdResolved(doc, receipt);
      resolvedHeld++;
    }

    return done({ scanned, resolvedHeld, stillPending, cappedSkipped });
  } catch (err: any) {
    return done({ errorMessage: err?.message ?? String(err) });
  }
}

/** Single-flight wrapper — never overlap two sweeps on the single Citrix session. */
async function safeSweep(): Promise<ReverifySweepResult> {
  if (_inFlight) {
    return {
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      scanned: 0, resolvedHeld: 0, stillPending: 0,
      cappedSkipped: 0, skipped: 'previous_in_flight', errorMessage: null,
    };
  }
  _inFlight = (async () => {
    const r = await runReverifySweepOnce();
    _lastResult = r;
    if (r.skipped) {
      console.log(`[winin-reverify] sweep skipped (${r.skipped})`);
    } else if (r.errorMessage) {
      console.error(`[winin-reverify] sweep error: ${r.errorMessage}`);
    } else if (r.scanned) {
      console.log(
        `[winin-reverify] sweep ok scanned=${r.scanned} resolvedHeld=${r.resolvedHeld} ` +
        `stillPending=${r.stillPending} capped=${r.cappedSkipped}`,
      );
    }
    return r;
  })();
  try { return await _inFlight; }
  finally { _inFlight = null; }
}

/** Start the re-verify poller. Idempotent. */
export function startReverifyPoller(): void {
  if (_timer) return;
  console.log(`[winin-reverify] scheduled — every ${INTERVAL_MS / 1000}s, batch=${BATCH_LIMIT}, ` +
              `maxAttempts=${MAX_ATTEMPTS}, first run in ${FIRST_RUN_DELAY_MS / 1000}s`);
  setTimeout(() => {
    safeSweep().catch((err) => console.error(`[winin-reverify] initial sweep error: ${err.message}`));
  }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => {
    safeSweep().catch((err) => console.error(`[winin-reverify] tick error: ${err.message}`));
  }, INTERVAL_MS);
}

/** Stop the poller. Used by tests + graceful shutdown. */
export function stopReverifyPoller(): void {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

/** Diagnostic snapshot for a /api/winin/reverify/status endpoint. */
export function getReverifyPollerStatus() {
  return {
    running:    _timer != null,
    intervalMs: INTERVAL_MS,
    batchLimit: BATCH_LIMIT,
    maxAttempts: MAX_ATTEMPTS,
    inFlight:   _inFlight != null,
    lastResult: _lastResult,
  };
}
