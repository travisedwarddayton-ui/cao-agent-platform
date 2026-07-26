// Uber-reconciliation work ledger.
//
// One work ledger: `uber_reconciliation_ledger`. One row per UNIT OF
// WORK = (locationCode, payPeriodStart). MUTABLE state machine — distinct
// from the immutable `uber_reconciliation_events` audit log.
//
// Storage backend: LanceDB (CAO/bakery_reconciliation_uber_ledger) by default,
// or MongoDB when RECON_STORE=mongo. The state-machine logic (legal
// transitions, optimistic concurrency) lives here; the LanceDB persistence
// adapter (compare-and-set via withRowLock) is uber-ledger.lance.ts.
//
// Why a separate collection from events:
//   - events is APPEND-ONLY (one row per attempt). N attempts at the same
//     (location, period) = N rows. Source-of-truth for "what happened".
//   - ledger is ONE-ROW-PER-WORK-UNIT. N attempts at the same key = 1
//     row whose `state` field reflects current truth and whose
//     `attemptCount` increments. Source-of-truth for "what work exists
//     and where each piece stands".
//
// Cron and operator queries hit the ledger ("which reconciliations are
// ready to run?", "what's stuck in escalated?"). The graph writes to BOTH:
// events for the audit, ledger for the state transition.
//
// State machine:
//
//     [seeder]
//        ↓
//     expected ──(settlement date ≤ today)──▶ ready
//     ready    ──(graph starts)─────────────▶ running
//     running  ──(graph ends successfully)──▶ approved
//     running  ──(graph escalates)──────────▶ escalated
//     running  ──(graph fails)──────────────▶ failed
//     escalated ──(operator clears)─────────▶ ready
//     failed   ──(operator clears)──────────▶ ready
//     approved [TERMINAL]
//
// Optimistic concurrency: every transition checks the prior state in the
// update filter. If two graph runs race for the same row, one wins; the
// loser sees a no-op update result and bails. Eliminates split-brain.

import type { Collection } from 'mongodb';

import { getDb } from '../db/mongo.js';
import { useLance, eq } from '../db/lance.js';
import * as L from './uber-ledger.lance.js';

const COLLECTION = 'uber_reconciliation_ledger';

export type UberLedgerState =
  | 'expected'    // ledger row exists; settlement hasn't happened yet
  | 'ready'       // settlement date passed; eligible to be run
  | 'running'     // a graph invocation is in flight
  | 'approved'    // terminal; reconciliation complete in R365
  | 'escalated'   // operator action needed (diff_sign_drift, etc.)
  | 'failed';     // recoverable error; operator can re-queue

export interface UberLedgerRow {
  /** Deterministic id: "${locationCode}:${payPeriodStart}". */
  _id:                    string;
  locationCode:           string;
  payPeriodStart:         string;   // ISO YYYY-MM-DD (Mon)
  payPeriodEnd:           string;   // ISO YYYY-MM-DD (Sun)
  /** ISO YYYY-MM-DD — Uber's settlement date (typically Tue after period close). */
  expectedSettlementDate: string;

  state:                  UberLedgerState;
  /** Bumps every time a graph run is recorded against this row. */
  attemptCount:           number;
  /** Most recent run's audit-event id (= runId). Null until first run. */
  lastRunId:              string | null;
  lastRunStartedAt:       Date | null;
  lastRunCompletedAt:     Date | null;
  lastReasonCode:         string | null;
  lastReason:             string | null;

  /** Populated once the graph successfully approves. */
  bdNumber:               string | null;
  diffAmount:             number | null;
  residualAccountId:      string | null;

  /** Set when state ∈ {escalated, failed} so the dashboard can highlight. */
  needsOperatorReview:    boolean;
  /** Optional free-text note from the operator who last touched this row. */
  operatorNote:           string | null;

  // ─── Preview: the proposed Bank Deposit captured by the plan-only graph ──
  // Lets the dashboard render the 5 adjustment lines + Toast subtotal + computed
  // Deposit Total alongside Uber's Total Payout target BEFORE the operator
  // commits. Populated by saveLedgerPreview() after runUberPlanPreview().
  /** When the preview was generated. Null if no preview has been run. */
  previewedAt:            Date | null;
  /** Uber Total Payout (the strict-zero target). */
  previewUberTotalPayout: number | null;
  /** Uber settlement date (BD Date will be set to this on commit). */
  previewSettlementDate:  string | null;
  /** Sum of the 7 (or fewer) UberEats undeposited rows in-period. Gross-of-tax. */
  previewToastInPeriodTotal: number | null;
  /** The 5-row adjustment plan (4 mapped + 1 /Diff). Stored as a denormalised
   *  array because the store plays nicely with it and the UI just iterates. */
  previewAdjustments:     Array<{ glAccount: string; amount: number; sourceLine: string }> | null;
  /** Projected Deposit Total = previewToastInPeriodTotal + Σ(previewAdjustments).
   *  Stored explicitly so the UI doesn't recompute and the strict-zero check
   *  is stable. Should equal previewUberTotalPayout to the cent. */
  previewDepositTotal:    number | null;
  /** Preview-graph outcome: 'planned' / 'refused' / 'escalated'. */
  previewOutcome:         'planned' | 'refused' | 'escalated' | null;
  previewReasonCode:      string | null;
  previewReason:          string | null;
  /** Full UberPayout object captured at CSV-ingest time. Lets the commit
   *  graph's fetch_uber_payout node read from CSV-derived data instead
   *  of re-fetching from UEM. Null when the row was populated by anything
   *  other than CSV ingest (e.g. the populateUberLedger seeder, which
   *  pre-creates rows BEFORE a payout has been observed). When null,
   *  fetch_uber_payout falls back to the UemDriver. */
  previewUberPayoutRaw?:  import('./uber-commit-types.js').UberPayout | null;

  createdAt:              Date;
  updatedAt:              Date;
}

export async function uberLedgerCol(): Promise<Collection<UberLedgerRow>> {
  return (await getDb()).collection<UberLedgerRow>(COLLECTION);
}

export async function ensureUberLedgerIndexes(): Promise<void> {
  if (useLance()) { await L.ensureTable(); return; }
  const col = await uberLedgerCol();
  // Unique on (locationCode, payPeriodStart) — both via _id and via field
  // index for clarity in queries.
  await col.createIndex({ locationCode: 1, payPeriodStart: 1 }, { unique: true });
  // Board view: group by state, sort by payPeriodStart desc.
  await col.createIndex({ state: 1, payPeriodStart: -1 });
  // Operator-review highlights.
  await col.createIndex({ needsOperatorReview: 1, updatedAt: -1 });
  // Settlement-date promotion sweep (expected → ready).
  await col.createIndex({ state: 1, expectedSettlementDate: 1 });
  console.log(`[uber-ledger] Indexes ensured on ${COLLECTION}`);
}

function ledgerId(locationCode: string, payPeriodStart: string): string {
  return `${locationCode}:${payPeriodStart}`;
}

// ─── Upsert: ensure a row exists for a (location, period) ──────────────────

export interface UpsertLedgerRowInput {
  locationCode:           string;
  payPeriodStart:         string;
  payPeriodEnd:           string;
  expectedSettlementDate: string;
}

/** Idempotent: if a row already exists for (locationCode, payPeriodStart),
 *  this is a no-op (returns existing row). If not, creates a row in
 *  `expected` state. NEVER overwrites state of an existing row. */
export async function ensureLedgerRow(input: UpsertLedgerRowInput): Promise<UberLedgerRow> {
  const _id = ledgerId(input.locationCode, input.payPeriodStart);
  const now = new Date();
  const doc: UberLedgerRow = {
    _id,
    locationCode:           input.locationCode,
    payPeriodStart:         input.payPeriodStart,
    payPeriodEnd:           input.payPeriodEnd,
    expectedSettlementDate: input.expectedSettlementDate,
    state:                  'expected',
    attemptCount:           0,
    lastRunId:              null,
    lastRunStartedAt:       null,
    lastRunCompletedAt:     null,
    lastReasonCode:         null,
    lastReason:             null,
    bdNumber:               null,
    diffAmount:             null,
    residualAccountId:      null,
    needsOperatorReview:    false,
    operatorNote:           null,
    previewedAt:               null,
    previewUberTotalPayout:    null,
    previewSettlementDate:     null,
    previewToastInPeriodTotal: null,
    previewAdjustments:        null,
    previewDepositTotal:       null,
    previewOutcome:            null,
    previewReasonCode:         null,
    previewReason:             null,
    createdAt:              now,
    updatedAt:              now,
  };
  if (useLance()) return L.insertIfAbsent(doc);
  const col = await uberLedgerCol();
  const existing = await col.findOne({ _id });
  if (existing) return existing;
  try {
    await col.insertOne(doc);
    return doc;
  } catch (err: any) {
    // Race: another caller inserted between our findOne and insertOne.
    // Re-read and return.
    if (err?.code === 11000) {
      const winner = await col.findOne({ _id });
      if (winner) return winner;
    }
    throw err;
  }
}

// ─── Transition: state-machine guard with optimistic concurrency ───────────

/** All legal state transitions. Source of truth — anything not listed is
 *  rejected by transitionLedger(). */
const TRANSITIONS: Record<UberLedgerState, Set<UberLedgerState>> = {
  expected:  new Set<UberLedgerState>(['ready', 'failed']),     // failed = operator reject before settlement
  ready:     new Set<UberLedgerState>(['running', 'failed']),   // failed = operator reject before run
  running:   new Set<UberLedgerState>(['approved', 'escalated', 'failed']),
  escalated: new Set<UberLedgerState>(['ready', 'approved', 'failed']),  // failed = operator confirms rejection
  failed:    new Set<UberLedgerState>(['ready', 'approved']),
  approved:  new Set<UberLedgerState>([]),                       // terminal
};

export interface TransitionFields {
  lastRunId?:          string | null;
  lastRunStartedAt?:   Date | null;
  lastRunCompletedAt?: Date | null;
  lastReasonCode?:     string | null;
  lastReason?:         string | null;
  bdNumber?:           string | null;
  diffAmount?:         number | null;
  residualAccountId?:  string | null;
  operatorNote?:       string | null;
  /** Bump attemptCount by 1. Used when transitioning ready → running. */
  bumpAttempt?:        boolean;
}

export interface TransitionResult {
  ok:        boolean;
  /** Updated row on success; the read-of-record row on contention. */
  row:       UberLedgerRow | null;
  /** Why the transition didn't apply, if it didn't. */
  reason?:   'illegal_transition' | 'stale_from_state' | 'row_not_found';
}

/** Move a ledger row from `fromState` to `toState`. The update is guarded by
 *  both the id AND the current state, so a concurrent transition that already
 *  advanced past `fromState` causes our update to find nothing — we read the
 *  row and report a stale_from_state. Idempotent retries are safe. */
export async function transitionLedger(args: {
  locationCode:   string;
  payPeriodStart: string;
  fromState:      UberLedgerState;
  toState:        UberLedgerState;
  fields?:        TransitionFields;
}): Promise<TransitionResult> {
  const legal = TRANSITIONS[args.fromState];
  if (!legal || !legal.has(args.toState)) {
    return { ok: false, row: null, reason: 'illegal_transition' };
  }
  const _id = ledgerId(args.locationCode, args.payPeriodStart);

  const now = new Date();
  const $set: Partial<UberLedgerRow> = {
    state:               args.toState,
    needsOperatorReview: args.toState === 'escalated' || args.toState === 'failed',
    updatedAt:           now,
  };
  const fields = args.fields ?? {};
  if (fields.lastRunId          !== undefined) $set.lastRunId          = fields.lastRunId;
  if (fields.lastRunStartedAt   !== undefined) $set.lastRunStartedAt   = fields.lastRunStartedAt;
  if (fields.lastRunCompletedAt !== undefined) $set.lastRunCompletedAt = fields.lastRunCompletedAt;
  if (fields.lastReasonCode     !== undefined) $set.lastReasonCode     = fields.lastReasonCode;
  if (fields.lastReason         !== undefined) $set.lastReason         = fields.lastReason;
  if (fields.bdNumber           !== undefined) $set.bdNumber           = fields.bdNumber;
  if (fields.diffAmount         !== undefined) $set.diffAmount         = fields.diffAmount;
  if (fields.residualAccountId  !== undefined) $set.residualAccountId  = fields.residualAccountId;
  if (fields.operatorNote       !== undefined) $set.operatorNote       = fields.operatorNote;

  if (useLance()) {
    const updated = await L.casApply(_id, eq('state', args.fromState), doc => {
      Object.assign(doc, $set);
      if (fields.bumpAttempt) doc.attemptCount += 1;
    });
    if (updated) return { ok: true, row: updated };
    const current = await L.getRow(_id);
    if (!current) return { ok: false, row: null, reason: 'row_not_found' };
    return { ok: false, row: current, reason: 'stale_from_state' };
  }

  const col = await uberLedgerCol();
  const update: Record<string, unknown> = { $set };
  if (fields.bumpAttempt) update.$inc = { attemptCount: 1 };

  const result = await col.findOneAndUpdate(
    { _id, state: args.fromState },
    update,
    { returnDocument: 'after' },
  );
  const updated = (result as any)?.value ?? result;   // Driver version differences
  if (updated && typeof updated === 'object' && '_id' in (updated as Record<string, unknown>)) {
    return { ok: true, row: updated as UberLedgerRow };
  }
  // Filter didn't match — read the row to figure out why.
  const current = await col.findOne({ _id });
  if (!current) return { ok: false, row: null, reason: 'row_not_found' };
  return { ok: false, row: current, reason: 'stale_from_state' };
}

// ─── Settlement-date promotion sweep ───────────────────────────────────────

/** Promote every `expected` row whose settlement date has passed to `ready`.
 *  Idempotent. Runs from the seeder cron + the admin populate-ledger route.
 *  Returns the count of rows moved. */
export async function promoteExpiredToReady(asOf: Date = new Date()): Promise<number> {
  const today = asOf.toISOString().slice(0, 10);
  if (useLance()) return L.promoteExpired(today, asOf);
  const col = await uberLedgerCol();
  const res = await col.updateMany(
    { state: 'expected', expectedSettlementDate: { $lte: today } },
    { $set: { state: 'ready', updatedAt: asOf } },
  );
  return res.modifiedCount;
}

// ─── Read helpers ──────────────────────────────────────────────────────────

export interface LedgerFilter {
  state?:           UberLedgerState | UberLedgerState[];
  locationCode?:    string;
  payPeriodStart?:  string;
  needsOperatorReview?: boolean;
  limit?:           number;
}

export async function listLedger(filter: LedgerFilter = {}): Promise<UberLedgerRow[]> {
  if (useLance()) return L.listLedger(filter);
  const col = await uberLedgerCol();
  const q: Record<string, unknown> = {};
  if (filter.state) {
    q.state = Array.isArray(filter.state) ? { $in: filter.state } : filter.state;
  }
  if (filter.locationCode)        q.locationCode        = filter.locationCode;
  if (filter.payPeriodStart)      q.payPeriodStart      = filter.payPeriodStart;
  if (filter.needsOperatorReview !== undefined) q.needsOperatorReview = filter.needsOperatorReview;
  const limit = Math.min(Math.max(filter.limit ?? 500, 1), 5000);
  return col.find(q).sort({ payPeriodStart: -1, locationCode: 1 }).limit(limit).toArray();
}

/** Board view — grouped by state, useful for the operator dashboard. */
export async function getLedgerBoard(): Promise<Record<UberLedgerState, UberLedgerRow[]>> {
  const rows = await listLedger({ limit: 1000 });
  const board: Record<UberLedgerState, UberLedgerRow[]> = {
    expected: [], ready: [], running: [], approved: [], escalated: [], failed: [],
  };
  for (const r of rows) board[r.state].push(r);
  return board;
}

/** Find one row by canonical key. */
export async function getLedgerRow(locationCode: string, payPeriodStart: string): Promise<UberLedgerRow | null> {
  if (useLance()) return L.getRow(ledgerId(locationCode, payPeriodStart));
  const col = await uberLedgerCol();
  return col.findOne({ _id: ledgerId(locationCode, payPeriodStart) });
}

// ─── Preview persistence — capture what the plan-only graph computed ──────
//
// Called by the routes handler after `runUberPlanPreview()` returns. The
// preview fields are denormalised onto the ledger row so the dashboard
// renders without joining a second collection. Does NOT touch ledger state;
// preview is orthogonal to the state machine (a row in `escalated` can
// still have a fresh preview that the operator inspects before re-queuing).

export interface SaveLedgerPreviewInput {
  locationCode:           string;
  payPeriodStart:         string;
  previewedAt:            Date;
  uberTotalPayout:        number | null;
  settlementDate:         string | null;
  toastInPeriodTotal:     number | null;
  adjustments:            Array<{ glAccount: string; amount: number; sourceLine: string }> | null;
  depositTotal:           number | null;
  outcome:                'planned' | 'refused' | 'escalated';
  reasonCode:             string | null;
  reason:                 string | null;
  /** Optional — full UberPayout object from CSV. Stored on the ledger so
   *  the commit graph can read it back without re-fetching from UEM. */
  uberPayoutRaw?:         import('./uber-commit-types.js').UberPayout | null;
}

export async function saveLedgerPreview(input: SaveLedgerPreviewInput): Promise<UberLedgerRow | null> {
  const _id = ledgerId(input.locationCode, input.payPeriodStart);
  const patch: Partial<UberLedgerRow> = {
    previewedAt:               input.previewedAt,
    previewUberTotalPayout:    input.uberTotalPayout,
    previewSettlementDate:     input.settlementDate,
    previewToastInPeriodTotal: input.toastInPeriodTotal,
    previewAdjustments:        input.adjustments,
    previewDepositTotal:       input.depositTotal,
    previewOutcome:            input.outcome,
    previewReasonCode:         input.reasonCode,
    previewReason:             input.reason,
    updatedAt:                 new Date(),
  };
  // Capture the raw UberPayout when it's provided (CSV-ingest path). Skip when
  // the caller didn't pass it so the UEM-driven preview-all-ready path doesn't
  // clobber a previously-captured CSV payload with null.
  if (input.uberPayoutRaw !== undefined) patch.previewUberPayoutRaw = input.uberPayoutRaw;

  if (useLance()) return L.patchRow(_id, patch);
  const col = await uberLedgerCol();
  const result = await col.findOneAndUpdate(
    { _id },
    { $set: patch },
    { returnDocument: 'after' },
  );
  return (result as any)?.value ?? (result as UberLedgerRow | null);
}

// ─── Operator-driven transitions (re-queue / manual-approve) ───────────────

/** Move an escalated or failed row back to ready so cron / button can retry.
 *  Returns the transition result. */
export async function operatorReQueue(args: {
  locationCode:   string;
  payPeriodStart: string;
  operatorNote?:  string;
}): Promise<TransitionResult> {
  const row = await getLedgerRow(args.locationCode, args.payPeriodStart);
  if (!row) return { ok: false, row: null, reason: 'row_not_found' };
  if (row.state !== 'escalated' && row.state !== 'failed') {
    return { ok: false, row, reason: 'illegal_transition' };
  }
  return transitionLedger({
    locationCode:   args.locationCode,
    payPeriodStart: args.payPeriodStart,
    fromState:      row.state,
    toState:        'ready',
    fields:         { operatorNote: args.operatorNote ?? null, lastReasonCode: null, lastReason: null },
  });
}

/** Operator-explicit rejection. Carlos clicks "Reject" on a ledger row to
 *  say "do not auto-process this period × location" — possibly because the
 *  period is invalid, the location is closed, or the Uber payout looks
 *  wrong. The row transitions to `failed` with reasonCode='operator_rejected'
 *  so it stays visible in the review queue (Approved is terminal-good;
 *  Failed is terminal-with-note). Operator can re-queue later if they
 *  reconsider. Allowed from expected, ready, escalated, and failed (no-op
 *  on failed if the note differs — just updates the note). Not allowed from
 *  `running` (would race the graph) or `approved` (terminal). */
export async function operatorReject(args: {
  locationCode:   string;
  payPeriodStart: string;
  operatorNote:   string;
}): Promise<TransitionResult> {
  const row = await getLedgerRow(args.locationCode, args.payPeriodStart);
  if (!row) return { ok: false, row: null, reason: 'row_not_found' };
  if (row.state === 'running' || row.state === 'approved') {
    return { ok: false, row, reason: 'illegal_transition' };
  }
  // failed → failed: same terminal state, just refresh the note + reason.
  if (row.state === 'failed') {
    if (useLance()) {
      const updated = await L.casApply(row._id, eq('state', 'failed'), doc => {
        Object.assign(doc, {
          operatorNote:   args.operatorNote,
          lastReasonCode: 'operator_rejected',
          lastReason:     args.operatorNote,
          updatedAt:      new Date(),
        });
      });
      return updated
        ? { ok: true, row: updated }
        : { ok: false, row, reason: 'stale_from_state' };
    }
    const col = await uberLedgerCol();
    const now = new Date();
    const result = await col.findOneAndUpdate(
      { _id: row._id, state: 'failed' },
      {
        $set: {
          operatorNote:    args.operatorNote,
          lastReasonCode:  'operator_rejected',
          lastReason:      args.operatorNote,
          updatedAt:       now,
        },
      },
      { returnDocument: 'after' },
    );
    const updated = (result as any)?.value ?? result;
    return updated && '_id' in updated
      ? { ok: true, row: updated as UberLedgerRow }
      : { ok: false, row, reason: 'stale_from_state' };
  }
  return transitionLedger({
    locationCode:   args.locationCode,
    payPeriodStart: args.payPeriodStart,
    fromState:      row.state,
    toState:        'failed',
    fields: {
      operatorNote:   args.operatorNote,
      lastReasonCode: 'operator_rejected',
      lastReason:     args.operatorNote,
    },
  });
}

/** Operator-manual completion (they fixed it directly in R365). Force the
 *  row to `approved` regardless of intermediate state. Auditable via the
 *  operatorNote. */
export async function operatorMarkApproved(args: {
  locationCode:   string;
  payPeriodStart: string;
  bdNumber:       string;
  operatorNote:   string;
}): Promise<TransitionResult> {
  const row = await getLedgerRow(args.locationCode, args.payPeriodStart);
  if (!row) return { ok: false, row: null, reason: 'row_not_found' };
  if (row.state === 'approved') return { ok: true, row };
  // Allow from any non-terminal state. Implemented as a compare-and-set since
  // multiple from-states are valid (guard: not already approved).
  if (useLance()) {
    const updated = await L.casApply(row._id, "state <> 'approved'", doc => {
      Object.assign(doc, {
        state:                'approved' as UberLedgerState,
        bdNumber:             args.bdNumber,
        operatorNote:         args.operatorNote,
        needsOperatorReview:  false,
        lastRunCompletedAt:   new Date(),
        updatedAt:            new Date(),
      });
    });
    return updated
      ? { ok: true, row: updated }
      : { ok: false, row, reason: 'stale_from_state' };
  }
  const col = await uberLedgerCol();
  const now = new Date();
  const result = await col.findOneAndUpdate(
    { _id: row._id, state: { $ne: 'approved' } },
    {
      $set: {
        state:                'approved',
        bdNumber:             args.bdNumber,
        operatorNote:         args.operatorNote,
        needsOperatorReview:  false,
        lastRunCompletedAt:   now,
        updatedAt:            now,
      },
    },
    { returnDocument: 'after' },
  );
  const updated = (result as any)?.value ?? result;
  return updated && '_id' in updated
    ? { ok: true, row: updated as UberLedgerRow }
    : { ok: false, row, reason: 'stale_from_state' };
}

// ─── Admin / maintenance ───────────────────────────────────────────────────

/** Delete every ledger row. Returns the count removed. */
export async function purgeLedger(): Promise<number> {
  if (useLance()) return L.purge();
  const col = await uberLedgerCol();
  const n = await col.countDocuments({});
  await col.deleteMany({});
  return n;
}

/** Total ledger row count. */
export async function countLedger(): Promise<number> {
  if (useLance()) return (await listLedger({ limit: 5000 })).length;
  const col = await uberLedgerCol();
  return col.countDocuments({});
}

/** Null out the preview fields on rows whose preview was refused with
 *  `driver_not_configured` (the bogus previews the reset-bad-previews admin
 *  route clears). Returns the count cleared. */
export async function clearDriverNotConfiguredPreviews(): Promise<number> {
  const cleared: Partial<UberLedgerRow> = {
    previewedAt:                null,
    previewUberTotalPayout:     null,
    previewSettlementDate:      null,
    previewToastInPeriodTotal:  null,
    previewAdjustments:         null,
    previewDepositTotal:        null,
    previewOutcome:             null,
    previewReasonCode:          null,
    previewReason:              null,
    updatedAt:                  new Date(),
  };
  if (useLance()) {
    const targets = (await listLedger({ limit: 5000 }))
      .filter(r => r.previewOutcome === 'refused' && r.previewReasonCode === 'driver_not_configured');
    for (const r of targets) await L.patchRow(r._id, cleared);
    return targets.length;
  }
  const col = await uberLedgerCol();
  const res = await col.updateMany(
    { previewOutcome: 'refused', previewReasonCode: 'driver_not_configured' },
    { $set: cleared },
  );
  return res.modifiedCount;
}
