// Uber Eats → R365 Bank-Deposit reconciliation types.
//
// Source-of-truth: project memory `cao-uber-eats-payout-reconciliation-canonical-workflow-2026-05-14`
// in Hivemind. Derived from Carlos's silent screen recording 2026-05-14.
//
// Mirror of DSS commit types — same reason-code taxonomy style, same audit-event
// shape, same fail-closed invariants. The novel pieces (vs DSS) are:
//   1. Two external systems read (UEM + R365), not one.
//   2. A pure plan-compute step that builds 5 adjustment rows with a /Diff
//      residual that ABSORBS sub-cent variance so strict-zero stays gate-able.
//   3. A soft-cap on |/Diff| so a category change in Uber's schema escalates
//      instead of plugging the new gap into the residual silently.
//
// Strict-zero is enforced on the DEPOSIT TOTAL ≡ uber.totalPayout (R-UBER-5),
// not on the /Diff line itself.

// ─── Reason codes (V1 — structured taxonomy) ────────────────────────────────

export type UberReconReasonCode =
  // Pre-flight refusals (no R365 mutation)
  | 'triple_missing'                  // node 1 — store↔location↔account mapping absent/stale
  | 'bad_pay_period'                  // node 2 — not a Mon→Sun 7-day window
  | 'uem_store_not_found'              // node 3 — UEM doesn't have a store for this id
  | 'uem_no_payout_for_period'         // node 3 — Uber hasn't settled this period yet
  | 'uem_breakdown_unreadable'         // node 3 — vision agent could not parse
  | 'uem_breakdown_inconsistent'       // node 3 — Σ(parts) ≠ totalPayout (Uber schema drifted)
  | 'r365_no_undeposited_rows'         // node 4 — empty grid (Toast import didn't run)
  | 'r365_missing_in_period_days'      // node 4 — fewer than 7 days in the window (data gap)
  | 'already_approved'                 // node 1.5 — ledger row is already `approved`; refusing to avoid duplicate BD
  | 'concurrent_run'                   // node 1.5 — ledger row is already `running`; another graph invocation in flight
  | 'bd_already_exists'                // node 1.5 — ledger row carries a bdNumber even though state ≠ 'approved' (partial-failure indicator: R365 has a BD, our writeback crashed)
  | 'already_synced_per_audit'         // node 1.5 — recon-audit collection has a prior outcome='approved' for this (location, period); refusing to avoid duplicate BD
  | 'diff_sign_drift'                  // node 6 — /Diff sign flipped vs historical pattern
  | 'audit_persist_failed_pending'     // node 7 — couldn't record the pending event
  // R365-side refusals (may leave a partial BD; recovery node will unapprove)
  | 'r365_login_failed'                // pre-graph — credential login to caobakerycafe.restaurant365.com refused
  | 'bd_already_posted_in_r365'        // node 2.6 — existing-BD cache shows an Approved BD already lives in R365 for this (location, settlement-date). R-UBER-7 invariant.
  | 'r365_form_load_failed'            // node 8
  | 'r365_account_autocomplete_failed' // node 8
  | 'r365_location_set_failed'         // node 8
  | 'r365_date_set_failed'             // node 8
  | 'r365_undeposited_tick_failed'     // node 8 — some rows didn't tick
  | 'r365_adjustment_add_failed'       // node 8 — one of the 5 rows didn't insert
  | 'deposit_total_mismatch_pre_approve' // node 9 — strict-zero gate #1
  | 'r365_approve_rejected'            // node 10 — server-side rejection on Approve click
  | 'post_approve_drift'               // node 11 — strict-zero gate #2 after Approve
  | 'audit_persist_failed_complete'    // node 12 — couldn't write the terminal event
  // Internal
  | 'driver_not_configured'            // any node — UBER_RECON_DRIVER not set / mis-set
  | 'unexpected_error';                // catch-all; carries the original error text

export type UberReconOutcome = 'approved' | 'refused' | 'escalated';

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface UberReconUser {
  userId:        string;
  userName:      string;
  userEmail:     string;
}

export interface UberReconInput {
  /** UUID for this run. Used as audit _id (one row in uber_reconciliation_events). */
  runId:         string;
  /** R365 location code, e.g. "21 - Quail Roost". */
  locationCode:  string;
  /** ISO date YYYY-MM-DD — must be a Monday (R-UBER-2). */
  payPeriodStart: string;
  /** ISO date YYYY-MM-DD — must be the Sunday 6 days after start. */
  payPeriodEnd:  string;
  /** Operator who triggered the run (button) or 'system' for cron. */
  user:          UberReconUser;
  /** 'cron' (weekly Tue 09:00 ET) | 'operator' (UI button) | 'replay' (admin retry). */
  source:        'cron' | 'operator' | 'replay';
}

// ─── Triple lookup (R-UBER-1) ──────────────────────────────────────────────

export interface StoreTriple {
  /** Uber Eats Manager store UUID — embedded in UEM URLs. */
  uemStoreId:           string;
  /** Display name in UEM store selector — used by the vision agent to verify. */
  uemStoreName:         string;
  /** R365 location string as stored in DSS rows, e.g. "21 - Quail Roost". */
  r365Location:         string;
  /** R365 checking account autocomplete value, e.g. "14033 - Quail Roost -1813". */
  r365CheckingAccount:  string;
  /** When was this mapping last visually verified by an operator. Older than
   *  STORE_MAPPING_MAX_AGE_DAYS triggers a node-1 refusal. */
  lastVerifiedAt:       Date;
}

// ─── Uber Pay breakdown (node 3 output) ────────────────────────────────────

export interface UberPayout {
  /** Sum of all Uber sub-lines = what hits the merchant bank account. */
  totalPayout:                    number;
  /** Pre-deduction gross earnings. Toast-side undeposited ≈ this + customer tax. */
  earnings:                       number;
  /** Negative — Uber-side marketing/ad spend (the UEM banner offers). */
  marketing:                      number;
  /** Negative — Uber's commission + delivery fees. */
  uberFees:                       number;
  /** Negative — refunds + order-error reimbursements. */
  netOrderErrorAdjustments:       number;
  /** Net of taxOnEarnings + taxOnNoeAdj + marketplaceFacilitatorTax = $0 by design. */
  netTaxes:                       number;
  /** Positive — customer-collected sales tax on earnings. */
  taxOnEarnings:                  number;
  /** Negative — tax refund on NOE adjustments. */
  taxOnNetOrderErrorAdjustments:  number;
  /** Negative — what Uber retains to remit to the state under marketplace facilitator law. */
  marketplaceFacilitatorTax:      number;
  /** ISO YYYY-MM-DD — the date Uber credits the merchant bank account (R-UBER-6). */
  settlementDate:                 string;
  /** Uber's internal payout id — for traceability. */
  transactionId:                  string;
  /** ISO timestamp when this was read off UEM. */
  readAt:                         string;
  /** Per-day Sales + Total Payout from the UEM Daily-payout strip on the
   *  right side of the Payouts page. Used by node 4 to cross-check date
   *  existence against R365's grid (Carlos's SOP: "Select the dates of the
   *  daily payouts from the uber page"). Null if UEM couldn't read it —
   *  cross-check is then skipped (graceful degradation). */
  dailyBreakdown?:                UberDailyPayoutDay[] | null;
}

export interface UberDailyPayoutDay {
  /** ISO YYYY-MM-DD. */
  date:        string;
  /** Net sales for that day as reported by UEM (excludes customer tax — so
   *  this number is SMALLER than R365's UberEats undeposited row for the
   *  same date by approximately the day's tax_on_earnings.) */
  sales:       number;
  /** What Uber paid out for that day (sales minus that day's fees + taxes). */
  totalPayout: number;
}

// ─── Toast Undeposited Payments (node 4 output) ────────────────────────────

export interface UndepositedRow {
  /** ISO YYYY-MM-DD of the order day (R365 transaction date). */
  date:        string;
  /** Gross daily amount as imported from Toast. */
  amount:      number;
  /** R365 transaction GUID — what the driver actually ticks in the grid. */
  r365TxnId:   string;
  /** Computed by node 4: payPeriodStart ≤ date ≤ payPeriodEnd. */
  inPeriod:    boolean;
}

// ─── Plan (node 5 output) ──────────────────────────────────────────────────

export type AdjustmentSourceLine =
  | 'marketing' | 'uberFees' | 'noeAdj' | 'mktFacTax' | 'diff';

export interface AdjustmentRow {
  /** Full R365 GL account string, e.g. "70500 - Marketing & Advertising". */
  glAccount:    string;
  /** Always negative or zero (the deposit reduces by adjustments). */
  amount:       number;
  /** Which Uber sub-line this row mirrors. 'diff' is the residual. */
  sourceLine:   AdjustmentSourceLine;
}

/** Plan produced by the pure compute node BEFORE any R365 mutation. Carries
 *  only the four mapped rows + an *estimate* of /Diff. The actual /Diff is
 *  derived live in `bd_compute_and_enter_diff_live` from R365's running
 *  Deposit Total — Carlos's SOP step: "any difference at that point" —
 *  because R365's display is the authoritative source of what number must
 *  be plugged. The estimate is used by `gate_diff_sign_drift` to detect
 *  upstream category changes against historical pattern. */
export interface DepositPlanEstimate {
  /** Four mapped rows: marketing, uberFees, noeAdj, mktFacTax. NO /Diff. */
  mappedAdjustments:     AdjustmentRow[];
  /** Estimated /Diff (uber.totalPayout - toastInPeriod - sum(mapped)).
   *  Compared against historical sign pattern by gate_diff_sign_drift. */
  estimatedDiff:         number;
  /** What the R365 deposit total MUST read after all rows are typed (=
   *  uber.totalPayout). Drives the strict-zero gate. */
  expectedDepositTotal:  number;
}

/** Full plan after the live /Diff has been computed from R365's running
 *  Deposit Total. Adjustments now has 5 rows. The audit row's `plan`
 *  field is updated to this once node 10 completes. */
export interface DepositPlanActual extends DepositPlanEstimate {
  /** Exactly 5 rows: marketing, uberFees, noeAdj, mktFacTax, diff. */
  adjustments:           AdjustmentRow[];
  /** The signed residual booked to 44500 /Diff — computed from R365's live
   *  Deposit Total after the four mapped rows landed. Positive when Uber
   *  paid out more than R365's running total reflects (rare); negative in
   *  the common case. */
  diffAmount:            number;
  /** R365's Deposit Total at the moment the live read happened — i.e. with
   *  exactly the four mapped rows entered, before the /Diff row. Audited
   *  for the /Diff distribution analytics. */
  liveTotalBeforeDiff:   number;
}

/** Compatibility alias for existing references — the audit doc carries
 *  either an estimate (if the run refused before /Diff was entered) or the
 *  actual (if it got past node 10). */
export type DepositPlan = DepositPlanEstimate | DepositPlanActual;

// ─── R365 Bank Deposit form reference (nodes 8+) ───────────────────────────

export interface R365BankDepositRef {
  bdNumber:             string;          // "BD072305"
  formUrl:              string;          // full R365 deep link
  status:               'Unapproved' | 'Approved';
  /** The Deposit Total as re-read from the form. Updated by verify nodes. */
  actualDepositTotal?:  number;
}

// ─── Audit event (uber_reconciliation_events doc) ──────────────────────────

export type UberReconStatus = 'pending' | 'approved' | 'refused' | 'escalated';

export interface UberReconEventDoc {
  _id:               string;            // = runId
  attemptNumber:     number;
  locationCode:      string;
  payPeriodStart:    string;
  payPeriodEnd:      string;
  triple:            StoreTriple | null;
  uberPayout:        UberPayout | null;
  toastInPeriodTotal: number | null;
  plan:              DepositPlan | null;
  r365Bd:            R365BankDepositRef | null;
  source:            UberReconInput['source'];
  triggeredBy:       string;             // userId
  triggeredByName:   string;
  triggeredByEmail:  string;
  startedAt:         Date;
  completedAt:       Date | null;
  status:            UberReconStatus;
  outcome:           UberReconOutcome | null;
  reasonCode:        UberReconReasonCode | null;
  reason:            string | null;

  // ─── Denormalized fields for fast analytics queries ────────────────────
  // Required by `pattern_strict_zero_with_diff_residual` gate #4: persist
  // (payout_id, mapped_lines_total, residual, residual_account_id) so the
  // /Diff distribution can be summed/aggregated over time without scanning
  // the nested `plan.adjustments` array. Top-level → indexable.
  /** Uber's own payout id (= UberPayout.transactionId). Null if the run
   *  refused before fetch_uber_payout. */
  uberTransactionId:   string | null;
  /** Sum of the 4 mapped adjustment rows (always ≤ 0). Null pre-compute. */
  mappedLinesTotal:    number | null;
  /** Signed /Diff residual booked to 44500. Mirror of plan.diffAmount if
   *  the run got past node 10; mirror of plan.estimatedDiff otherwise. */
  residualAmount:      number | null;
  /** Always "44500 - Ubereats /Diff" when residual is non-null. Explicit
   *  so cross-workflow analytics can find all residual-line activity by
   *  GL account without joining on adjustment-line semantics. */
  residualAccountId:   string | null;
}

// ─── Graph result (terminal return shape) ──────────────────────────────────

export interface UberReconResult {
  runId:            string;
  outcome:          UberReconOutcome;
  reasonCode:       UberReconReasonCode | null;
  reason:           string | null;
  bdNumber:         string | null;       // populated when outcome=approved
  diffAmount:       number | null;       // populated when plan computed
  durationMs:       number;
}

// ─── Audit event records emitted during run (in-memory; for SSE) ───────────

export interface NodeEvent {
  nodeId:           string;
  eventType:        'started' | 'completed' | 'failed' | 'skipped';
  timestamp:        string;              // ISO
  details?:         Record<string, unknown>;
}
