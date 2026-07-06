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

const POLL_INTERVAL_MS = Number(process.env.WININ_POLL_INTERVAL_MS) || 180_000;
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

/** Start the autonomous poller. Idempotent — calling twice is a no-op. */
export function startWininPoller(): void {
  if (_timer) return;     // already running
  console.log(`[winin-poller] scheduled — every ${POLL_INTERVAL_MS / 1000}s, batch=${BATCH_LIMIT}, first run in ${FIRST_RUN_DELAY_MS / 1000}s`);
  setTimeout(() => {
    safeSweep().catch(err => console.error(`[winin-poller] initial sweep error: ${err.message}`));
  }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => {
    safeSweep().catch(err => console.error(`[winin-poller] tick error: ${err.message}`));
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
    batchLimit:     BATCH_LIMIT,
    inFlight:       _inFlight != null,
    lastResult:     _lastResult,
  };
}
