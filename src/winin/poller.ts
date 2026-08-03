// Winin deposit-ingest poller — autonomous driver.
//
// Travis 2026-05-13: "the graph should fire it off when I click on the agent,
// and the agent state keeps polling." This file is the answer. The deposit-
// ingest LangGraph in deposit-ingest-graph.ts is the procedure; this file
// schedules it.
//
// Architecture matches src/bakery/poller.ts:
//   • One setInterval per cadence, started at server boot
//   • Single-flight per tick (skip if previous still in flight)
//   • Pure-functional core (runDepositIngestSweepOnce) is unit-testable
//   • Configurable interval via env, sensible default
//
// Design choices:
//   • Default cadence = 180s (3 min). Deposits arrive every few minutes
//     during operator hours; 3-min latency between arrival and "appears
//     on the dashboard" is well within Carlos's manual SLA target.
//   • Per-tick batch limit = 25 emails. Bounded so one bad burst doesn't
//     monopolize the loop; remaining emails picked up next tick.
//   • Auto-skips when no deposit source is configured (e.g. fresh deploy
//     before an operator runs the connect flow).
//   • Auto-skips when OAuth token missing (e.g. revoked grant).
//   • Concurrency-safe: the deposit-ingest graph's check_idempotency
//     short-circuits on duplicates, so even if two pollers race they
//     converge to the same state.

import { runDepositIngestGraph, type IngestOutcome } from './deposit-ingest-graph.js';
import { getWininDepositSource } from './user_config.js';
import { fetchWorkerDepositEmails, markGmailMessageRead } from './emails.js';
import { hasToken } from '../email/oauth.js';
import { getUserAccountsMongo } from '../db/mongo.js';
import {
  composioGmailEnabled,
  connectionStatus as composioConnectionStatus,
  fetchWorkerDepositEmails as composioFetchDepositEmails,
  markRead as composioMarkRead,
} from '../integrations/composio/gmail.js';

// 45s, was 180s. Grounded, not guessed: the live IWCS verify inside a sweep has
// a 22s median (818 timed node execs, 2026-08-03), so the interval — not the
// work — was the dominant term in a 7-11 minute end-to-end. A sweep with nothing
// new costs one Gmail list call and then short-circuits on idempotency.
// Override with WININ_POLL_INTERVAL_MS; the env knob is unchanged.
const POLL_INTERVAL_MS = Number(process.env.WININ_POLL_INTERVAL_MS) || 45_000;
// One extra sweep this soon after a sweep that ingested something, to drain a
// burst without waiting a whole interval per batch.
const FAST_FOLLOWUP_MS = Number(process.env.WININ_POLL_FAST_FOLLOWUP_MS) || 10_000;
const BATCH_LIMIT      = Number(process.env.WININ_POLL_BATCH_LIMIT) || 25;
const FIRST_RUN_DELAY_MS = 30_000;

let _timer:       NodeJS.Timeout | null = null;
let _inFlight:    Promise<SweepResult> | null = null;
let _lastResult:  SweepResult | null = null;

export interface SweepResult {
  startedAt:     string;
  finishedAt:    string;
  fetched:       number;
  byOutcome:     Record<IngestOutcome, number>;
  skipped:       null | 'no_source' | 'no_token' | 'previous_in_flight';
  errorMessage:  string | null;
}

const ZERO_COUNTS = (): Record<IngestOutcome, number> => ({
  created: 0, updated: 0, saved_unread: 0, quarantined: 0,
  parse_failed: 0, duplicate: 0, submit_failed: 0, refund_recognized: 0,
});

/** Single sweep — fetch unread → run graph per email → aggregate. Pure-ish
 *  (only side effect is the Mongo + Gmail mutations inside the graph). Always
 *  resolves; never throws. The poller's setInterval relies on this contract.
 *  Exported for unit tests + the manual "force a poll now" endpoint. */
export async function runDepositIngestSweepOnce(): Promise<SweepResult> {
  const startedAt = new Date().toISOString();
  const skel = (skipped: SweepResult['skipped'], err: string | null = null): SweepResult => ({
    startedAt,
    finishedAt: new Date().toISOString(),
    fetched:    0,
    byOutcome:  ZERO_COUNTS(),
    skipped,
    errorMessage: err,
  });

  try {
    const src = await getWininDepositSource();
    if (!src) return skel('no_source');

    // ── Composio-backed source ────────────────────────────────────────────
    // Composio's verified app holds the tokens; there is no local OAuth token
    // or EmailAccount row. Read unread + mark-read via Composio's Gmail tools.
    // The ingest graph (route/parse/idempotency/verify/submit) is identical —
    // only the fetch/mark-read IO differs.
    if (src.backend === 'composio') {
      if (!composioGmailEnabled()) {
        return skel('no_token', 'composio gmail not configured (COMPOSIO_API_KEY / COMPOSIO_GMAIL_AUTH_CONFIG)');
      }
      const status = await composioConnectionStatus(src.userId);
      if (!status.connected) return skel('no_token', `composio gmail connection ${status.status}`);

      const emails = await composioFetchDepositEmails(src.userId, BATCH_LIMIT);
      const byOutcome = ZERO_COUNTS();
      for (const e of emails) {
        const r = await runDepositIngestGraph({
          messageId:  e.id,
          from:       e.from,
          subject:    e.subject,
          body:       e.body ?? '',
          receivedAt: e.receivedAt,
          markRead:   async (mid) => { await composioMarkRead(src.userId, mid); },
        });
        byOutcome[r.outcome] += 1;
      }
      return {
        startedAt,
        finishedAt: new Date().toISOString(),
        fetched:    emails.length,
        byOutcome,
        skipped:    null,
        errorMessage: null,
      };
    }

    // ── OAuth (first-party googleapis) path ───────────────────────────────
    if (!(await hasToken(src.userId, src.accountId))) return skel('no_token');

    const accounts = await getUserAccountsMongo(src.userId);
    const account  = accounts.find(a => a._id === src.accountId);
    if (!account) return skel('no_source', `deposit source account ${src.accountId} no longer registered`);

    const emails = await fetchWorkerDepositEmails(src.userId, {
      id:           account._id,
      email:        account.address,
      label:        account.label,
      businessLine: account.businessLine,
      active:       true,
      provider:     account.provider,
    }, BATCH_LIMIT);

    const byOutcome = ZERO_COUNTS();
    for (const e of emails) {
      const r = await runDepositIngestGraph({
        messageId:  e.id,
        from:       e.from,
        subject:    e.subject,
        body:       e.body ?? '',
        receivedAt: e.receivedAt,
        markRead:   async (mid) => { await markGmailMessageRead(src.userId, account._id, mid); },
      });
      byOutcome[r.outcome] += 1;
    }

    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      fetched:    emails.length,
      byOutcome,
      skipped:    null,
      errorMessage: null,
    };
  } catch (err: any) {
    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      fetched:    0,
      byOutcome:  ZERO_COUNTS(),
      skipped:    null,
      errorMessage: err?.message ?? String(err),
    };
  }
}

/** Single-flight wrapper around the sweep. Returns the in-flight promise
 *  if one is already running rather than overlapping two sweeps. */
async function safeSweep(): Promise<SweepResult> {
  if (_inFlight) {
    // Skip this tick — surface the skip so we don't double-poll.
    return {
      startedAt:    new Date().toISOString(),
      finishedAt:   new Date().toISOString(),
      fetched:      0,
      byOutcome:    ZERO_COUNTS(),
      skipped:      'previous_in_flight',
      errorMessage: null,
    };
  }
  _inFlight = (async () => {
    const r = await runDepositIngestSweepOnce();
    _lastResult = r;
    if (r.skipped) {
      console.log(`[winin-poller] sweep skipped (${r.skipped})${r.errorMessage ? `: ${r.errorMessage}` : ''}`);
    } else if (r.errorMessage) {
      console.error(`[winin-poller] sweep error: ${r.errorMessage}`);
    } else {
      const oc = r.byOutcome;
      console.log(
        `[winin-poller] sweep ok fetched=${r.fetched} ` +
        `created=${oc.created} updated=${oc.updated} saved_unread=${oc.saved_unread} ` +
        `refund=${oc.refund_recognized} quarantined=${oc.quarantined} ` +
        `parse_failed=${oc.parse_failed} duplicate=${oc.duplicate} ` +
        `submit_failed=${oc.submit_failed}`,
      );
    }
    return r;
  })();
  try {
    return await _inFlight;
  } finally {
    _inFlight = null;
  }
}

/** Did the last sweep actually ingest something new? Drives the fast follow-up
 *  below. Kept separate from `_lastResult` so the scheduling decision is a
 *  single, testable predicate rather than a reach into the result shape. */
export function sweepCreatedWork(r: SweepResult | null): boolean {
  if (!r || r.skipped || r.errorMessage) return false;
  const o = r.byOutcome;
  return (o.created + o.updated + o.saved_unread + o.refund_recognized) > 0;
}

/** Start the autonomous poller. Idempotent — calling twice is a no-op.
 *
 *  WHY A FAST FOLLOW-UP (measured 2026-08-03)
 *  ──────────────────────────────────────────
 *  End-to-end latency for a deposit is dominated by WAITING, not working. From
 *  818 timed node executions in CAO.winin_process_ledger that day, the live IWCS
 *  customer verify has a median of 22s. The wall clock was 7-11 minutes. The
 *  difference is tick latency: a deposit that lands one second after a sweep
 *  waits a full interval before anything looks at it.
 *
 *  So the interval is the lever, and it is safe to shorten because a sweep with
 *  nothing new is cheap — one Gmail list call, then `check_idempotency`
 *  short-circuits every already-seen message before any IWCS work happens. The
 *  expensive path only runs when there is genuinely a new deposit.
 *
 *  On top of the shorter interval, a sweep that DID ingest something schedules
 *  one extra sweep sooner: deposits arrive in bursts (12 landed inside 105
 *  minutes on 2026-08-02), and the batch is capped at BATCH_LIMIT, so draining
 *  a burst otherwise costs one full interval per batch.
 *
 *  What this does NOT change: single-flight is still enforced by `_inFlight`, so
 *  a shorter interval can never overlap two sweeps; every skip/outcome path and
 *  every fail-closed gate in the ingest graph is untouched. This only decides
 *  WHEN to look, never WHAT to do with what it finds. */
export function startWininPoller(): void {
  if (_timer) return;     // already running
  console.log(
    `[winin-poller] scheduled — every ${POLL_INTERVAL_MS / 1000}s ` +
    `(fast follow-up ${FAST_FOLLOWUP_MS / 1000}s after a productive sweep), ` +
    `batch=${BATCH_LIMIT}, first run in ${FIRST_RUN_DELAY_MS / 1000}s`,
  );
  setTimeout(() => {
    safeSweep().catch(err => console.error(`[winin-poller] initial sweep error: ${err.message}`));
  }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => {
    safeSweep()
      .then(r => {
        // Burst drain. `safeSweep` is single-flight, so if the follow-up lands
        // while a sweep is still running it returns the in-flight promise
        // instead of starting a second one — the guard, not the timing, is what
        // makes this safe.
        if (sweepCreatedWork(r)) {
          setTimeout(() => {
            safeSweep().catch(err => console.error(`[winin-poller] follow-up sweep error: ${err.message}`));
          }, FAST_FOLLOWUP_MS);
        }
      })
      .catch(err => console.error(`[winin-poller] tick error: ${err.message}`));
  }, POLL_INTERVAL_MS);
}

/** Stop the poller. Used by tests + graceful shutdown. */
export function stopWininPoller(): void {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

/** Diagnostic snapshot for /api/winin/poller/status — what the operator sees
 *  in the "agent state" line under the dashboard. */
export function getWininPollerStatus() {
  return {
    running:        _timer != null,
    intervalMs:     POLL_INTERVAL_MS,
    fastFollowupMs: FAST_FOLLOWUP_MS,
    batchLimit:     BATCH_LIMIT,
    inFlight:       _inFlight != null,
    lastResult:     _lastResult,
  };
}
