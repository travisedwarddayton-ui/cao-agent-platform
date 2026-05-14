// Unit tests for the pure plan-compute helper.
//
// The canonical Quail Roost run (2026-05-14 walkthrough) is the primary
// fixture — values cited directly from the walkthrough frames.

import { describe, it, expect, afterEach } from 'vitest';

import { computeDepositPlan, UBER_GL_ACCOUNTS } from '../src/reconciliation/uber-deposit-plan.js';
import type { UberPayout } from '../src/reconciliation/uber-commit-types.js';

const QUAIL_ROOST_2026_05_04_TO_10: UberPayout = {
  // From walkthrough frame_006 + frame_030 + frame_038.
  totalPayout:                    1718.87,
  earnings:                       2593.22,
  marketing:                      -214.57,
  uberFees:                       -635.33,
  netOrderErrorAdjustments:       -24.45,
  netTaxes:                       0.00,
  taxOnEarnings:                  179.18,
  taxOnNetOrderErrorAdjustments:  -1.72,
  marketplaceFacilitatorTax:      -177.46,
  settlementDate:                 '2026-05-12',
  transactionId:                  'A8F7NHKPOD8TQ5Y',
  readAt:                         '2026-05-14T20:43:00Z',
};

// Sum of the 7 in-period UberEats undeposited rows from the walkthrough.
const QUAIL_ROOST_TOAST_IN_PERIOD = 2772.56;

const PRESERVE_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...PRESERVE_ENV };
});

describe('computeDepositPlan — canonical Quail Roost 2026-05-04 → 2026-05-10', () => {
  it('ties exactly to Uber totalPayout', () => {
    const plan = computeDepositPlan({
      uberPayout:          QUAIL_ROOST_2026_05_04_TO_10,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.expectedDepositTotal).toBe(1718.87);
  });

  it('produces the 5-row shape in canonical order', () => {
    const plan = computeDepositPlan({
      uberPayout:          QUAIL_ROOST_2026_05_04_TO_10,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.adjustments).toHaveLength(5);
    expect(plan.adjustments.map(r => r.sourceLine)).toEqual([
      'marketing', 'uberFees', 'noeAdj', 'mktFacTax', 'diff',
    ]);
  });

  it('uses the verified GL account strings from the walkthrough', () => {
    const plan = computeDepositPlan({
      uberPayout:          QUAIL_ROOST_2026_05_04_TO_10,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.adjustments[0].glAccount).toBe(UBER_GL_ACCOUNTS.marketing);
    expect(plan.adjustments[1].glAccount).toBe(UBER_GL_ACCOUNTS.uberFees);
    expect(plan.adjustments[2].glAccount).toBe(UBER_GL_ACCOUNTS.noeAdj);
    expect(plan.adjustments[3].glAccount).toBe(UBER_GL_ACCOUNTS.mktFacTax);
    expect(plan.adjustments[4].glAccount).toBe(UBER_GL_ACCOUNTS.diff);
  });

  it('matches the four mapped amounts to the Uber breakdown (always negative)', () => {
    const plan = computeDepositPlan({
      uberPayout:          QUAIL_ROOST_2026_05_04_TO_10,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.adjustments[0].amount).toBe(-214.57);
    expect(plan.adjustments[1].amount).toBe(-635.33);
    expect(plan.adjustments[2].amount).toBe(-24.45);
    expect(plan.adjustments[3].amount).toBe(-177.46);
  });

  it('books the residual to 44500 /Diff = -1.88 (the walkthrough value)', () => {
    const plan = computeDepositPlan({
      uberPayout:          QUAIL_ROOST_2026_05_04_TO_10,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.adjustments[4].amount).toBe(-1.88);
    expect(plan.diffAmount).toBe(-1.88);
  });

});

// (Soft-cap thresholding tests removed 2026-05-15 — the /Diff magnitude
//  cap was dropped. Strict-zero on the deposit total is the only gate; the
//  /Diff GL account 44500 is accounting completeness, not a tolerance.)

describe('computeDepositPlan — zero-residual case', () => {
  it('produces a 0.00 /Diff line when mapped lines tie exactly', () => {
    // Construct a payout where toastUndeposited + mapped = totalPayout exactly.
    const tidy: UberPayout = {
      totalPayout:                    1000.00,
      earnings:                       1100.00,
      marketing:                      -50.00,
      uberFees:                       -30.00,
      netOrderErrorAdjustments:       -20.00,
      netTaxes:                       0.00,
      taxOnEarnings:                  100.00,
      taxOnNetOrderErrorAdjustments:  0.00,
      marketplaceFacilitatorTax:      -100.00,
      settlementDate:                 '2026-01-08',
      transactionId:                  'TEST',
      readAt:                         '2026-01-09T00:00:00Z',
    };
    // 1200 - 50 - 30 - 20 - 100 = 1000 ✓
    const plan = computeDepositPlan({
      uberPayout: tidy,
      toastInPeriodTotal: 1200.00,
    });
    expect(plan.diffAmount).toBe(0);
    expect(plan.expectedDepositTotal).toBe(1000.00);
  });
});

describe('computeDepositPlan — sign normalisation', () => {
  it('treats positive Uber inputs as deductions (forces negative)', () => {
    const positiveInputs: UberPayout = {
      ...QUAIL_ROOST_2026_05_04_TO_10,
      // Some Uber API surfaces report fees as positive amounts.
      marketing:                  214.57,
      uberFees:                   635.33,
      netOrderErrorAdjustments:   24.45,
      marketplaceFacilitatorTax:  177.46,
    };
    const plan = computeDepositPlan({
      uberPayout:          positiveInputs,
      toastInPeriodTotal:  QUAIL_ROOST_TOAST_IN_PERIOD,
    });
    expect(plan.adjustments[0].amount).toBe(-214.57);
    expect(plan.adjustments[1].amount).toBe(-635.33);
    expect(plan.adjustments[2].amount).toBe(-24.45);
    expect(plan.adjustments[3].amount).toBe(-177.46);
  });
});
