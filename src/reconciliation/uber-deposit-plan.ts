// Pure plan-compute for the Uber reconciliation graph.
//
// Two pure functions, one for each phase:
//
//   computeDepositPlanEstimate — builds the FOUR mapped adjustment rows
//   (marketing, uberFees, noeAdj, mktFacTax) and an ESTIMATE of /Diff
//   based on abstract math (uber.totalPayout − toastInPeriod − sum(mapped)).
//   Used by the soft-cap gate BEFORE any R365 mutation.
//
//   computeLiveDiff — given a running Deposit Total just read from R365
//   AFTER the four mapped rows have been entered, returns the residual
//   that must be booked to 44500 /Diff for the deposit to tie to Uber's
//   totalPayout. This is the actual /Diff the graph types into R365 —
//   matching Carlos's SOP "any difference at that point", where "that
//   point" is the live R365 display.
//
// Why two functions: R365's display can apply rounding the abstract math
// doesn't see (Kendo numeric formatting, summation precision). Trusting
// R365's live total as the source-of-truth eliminates a class of off-by-
// one-cent bugs that would otherwise sneak past the strict-zero gate.
//
// Source-of-truth: project memory `cao-uber-eats-payout-reconciliation-
// canonical-workflow-2026-05-14` + Carlos's SOP `Uber posting into R365.docx`
// + 1fps frame index in LanceDB `frames` table.

import type {
  AdjustmentRow,
  DepositPlanEstimate,
  DepositPlanActual,
  UberPayout,
} from './uber-commit-types.js';
import { uberStrictZeroEpsilon } from './uber-soft-cap.js';

/** GL account strings exactly as they appear in R365's autocomplete (verified
 *  from the 2026-05-14 walkthrough frames 027 + 030 + 036 + 040). Hardcoded
 *  because they're chart-of-accounts identifiers — changing one means a
 *  CAO-wide accounting change, not a code change. */
export const UBER_GL_ACCOUNTS = {
  marketing: '70500 - Marketing & Advertising',
  uberFees:  '50603 - Delivery /Commission - Third party',
  noeAdj:    '45000 - Refunds',
  mktFacTax: '23002 - Uber - Market Place Facilitator - Taxes paid',
  diff:      '44500 - Ubereats /Diff',
} as const;

// ─── Phase 1: estimate (pre-mutation soft-cap gate) ─────────────────────────

export interface ComputePlanEstimateInput {
  uberPayout:          UberPayout;
  toastInPeriodTotal:  number;
}

/** Build the FOUR mapped rows + /Diff estimate. Pure. */
export function computeDepositPlanEstimate(input: ComputePlanEstimateInput): DepositPlanEstimate {
  const { uberPayout, toastInPeriodTotal } = input;

  // Force-negate each mapped amount. Uber's API reports marketing/fees/etc
  // with mixed signs across panels — we normalise to negative-as-deduction.
  const mapped: AdjustmentRow[] = [
    { glAccount: UBER_GL_ACCOUNTS.marketing, amount: -Math.abs(uberPayout.marketing),                 sourceLine: 'marketing' },
    { glAccount: UBER_GL_ACCOUNTS.uberFees,  amount: -Math.abs(uberPayout.uberFees),                  sourceLine: 'uberFees'  },
    { glAccount: UBER_GL_ACCOUNTS.noeAdj,    amount: -Math.abs(uberPayout.netOrderErrorAdjustments), sourceLine: 'noeAdj'    },
    { glAccount: UBER_GL_ACCOUNTS.mktFacTax, amount: -Math.abs(uberPayout.marketplaceFacilitatorTax),sourceLine: 'mktFacTax' },
  ];

  const mappedSum     = sumAmounts(mapped);
  const estimatedDiff = roundCents(uberPayout.totalPayout - (toastInPeriodTotal + mappedSum));

  return {
    mappedAdjustments:    mapped,
    estimatedDiff,
    expectedDepositTotal: roundCents(uberPayout.totalPayout),
  };
}

// ─── Phase 2: live /Diff (post-mapped-rows, pre-/Diff-entry) ────────────────

export interface ComputeLiveDiffInput {
  estimate:           DepositPlanEstimate;
  liveTotalBeforeDiff: number;
  uberTotalPayout:    number;
}

/** Given the running Deposit Total read live from R365 after the four mapped
 *  rows landed, compute the /Diff residual that ties the deposit to Uber's
 *  totalPayout. Returns the full plan (4 mapped + 1 /Diff). Pure. */
export function computeLiveDiff(input: ComputeLiveDiffInput): DepositPlanActual {
  const { estimate, liveTotalBeforeDiff, uberTotalPayout } = input;

  const diffAmount = roundCents(uberTotalPayout - liveTotalBeforeDiff);

  const adjustments: AdjustmentRow[] = [
    ...estimate.mappedAdjustments,
    { glAccount: UBER_GL_ACCOUNTS.diff, amount: diffAmount, sourceLine: 'diff' },
  ];

  // Self-check: typing this /Diff row should make the deposit tie. If the
  // abstract math says it won't, the function (or caller) is broken — throw.
  const projectedTotal = roundCents(liveTotalBeforeDiff + diffAmount);
  if (Math.abs(projectedTotal - uberTotalPayout) > uberStrictZeroEpsilon()) {
    throw new Error(
      `computeLiveDiff invariant violation: liveTotalBeforeDiff=${liveTotalBeforeDiff} + diff=${diffAmount} = ${projectedTotal} ≠ uberTotalPayout=${uberTotalPayout}`,
    );
  }

  return {
    ...estimate,
    adjustments,
    diffAmount,
    liveTotalBeforeDiff,
  };
}

// ─── Legacy/back-compat: single-shot compute (still used by some tests) ────

/** Backward-compatible single-shot plan computation. Produces the actual
 *  plan using the abstract math (i.e. treats abstract = live). Kept for
 *  tests that don't exercise the two-phase flow. Prefer the two-phase
 *  pair above for production graph code. */
export function computeDepositPlan(input: ComputePlanEstimateInput): DepositPlanActual {
  const estimate = computeDepositPlanEstimate(input);
  // liveTotal = toast + sum(mapped); diff = totalPayout − liveTotal.
  const liveTotalBeforeDiff = roundCents(input.toastInPeriodTotal + sumAmounts(estimate.mappedAdjustments));
  return computeLiveDiff({
    estimate,
    liveTotalBeforeDiff,
    uberTotalPayout: input.uberPayout.totalPayout,
  });
}

// ─── Internals ──────────────────────────────────────────────────────────────

function sumAmounts(rows: AdjustmentRow[]): number {
  return rows.reduce((s, r) => s + r.amount, 0);
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}
