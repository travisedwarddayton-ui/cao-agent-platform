// Winin deposit reconciliation poller.
//
// Travis 2026-05-14: every 10 min, pull IWCS-side posted deposits and
// reconcile against local pending+approved proposals. Hard match
// (idempotencyKey in operatorMemo) or strict soft match (phone exact +
// amount cents-exact + ±2hr of email receivedAt). Matched rows flip to
// status='executed' with recoverySource='cron_reconcile' or
// 'carlos_manual' respectively.
//
// Mirrors the architecture of src/winin/poller.ts (the deposit-ingest
// poller): one setInterval at server boot, single-flight per tick,
// in-memory latest-result for the dashboard. The TRUE backlog is the
// count of pending+approved rows AFTER this poller runs.

import { runReconcileGraph, type ReconcileResult } from './reconcile-graph.js';

const POLL_INTERVAL_MS = Number(process.env.WININ_RECONCILE_INTERVAL_MS) || 600_000;   // 10 min
const SINCE_DAYS       = Number(process.env.WININ_RECONCILE_SINCE_DAYS) || 30;
const FIRST_RUN_DELAY_MS = 60_000;   // 1 min after boot — let the ingest poller settle first

let _timer:      NodeJS.Timeout | null = null;
let _inFlight:   Promise<ReconcileResult> | null = null;
let _lastResult: ReconcileResult | null = null;
let _lastStartedAt: string | null = null;

export function getLatestReconcileResult(): { result: ReconcileResult | null; startedAt: string | null; running: boolean } {
  return {
    result:    _lastResult,
    startedAt: _lastStartedAt,
    running:   _inFlight !== null,
  };
}

async function tick(): Promise<void> {
  if (_inFlight) return;
  _lastStartedAt = new Date().toISOString();
  _inFlight = runReconcileGraph(SINCE_DAYS)
    .catch((err: any): ReconcileResult => ({
      asOf:                   new Date().toISOString(),
      endpointImplemented:    false,
      iwcsDepositsFetched:    0,
      iwcsDepositsWindowDays: SINCE_DAYS,
      localPendingConsidered: 0,
      matches:                [],
      remainingBacklogCount:  0,
      remainingBacklogCents:  0,
      sidecarError:           err?.message ?? String(err),
    }));
  try {
    _lastResult = await _inFlight;
  } finally {
    _inFlight = null;
  }
}

/** Start the periodic reconcile sweep. Idempotent — calling twice is a no-op
 *  (the second call returns without scheduling a duplicate timer). Mirrors
 *  startWininPoller() in poller.ts. */
export function startReconcilePoller(): void {
  if (_timer) return;
  console.log(`[winin-reconcile] scheduled — every ${POLL_INTERVAL_MS / 1000}s, since=${SINCE_DAYS}d, first run in ${FIRST_RUN_DELAY_MS / 1000}s`);
  // Kick off the first run after a short delay so the deposit-ingest
  // poller has time to do its first sweep first.
  setTimeout(() => { tick(); }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => { tick(); }, POLL_INTERVAL_MS);
}

/** Test / shutdown hook — stop the timer and forget the latest result. */
export function stopReconcilePoller(): void {
  if (_timer) clearInterval(_timer);
  _timer = null;
  _lastResult = null;
  _lastStartedAt = null;
}

/** Force a one-shot reconcile sweep, returning the result. Used by the
 *  "force reconcile now" UI action. Respects the single-flight guard —
 *  if a sweep is already in flight, returns the in-flight promise's
 *  result rather than spawning a second. */
export async function forceReconcileNow(): Promise<ReconcileResult> {
  if (_inFlight) return _inFlight;
  await tick();
  return _lastResult!;
}
