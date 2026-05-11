// Tests for predictPostTypeOverShort — the math behind the dashboard's
// pre-click prediction of whether the LangGraph's verifyGrid will accept
// or refuse a row after the platform types the deposit.

import { describe, it, expect } from 'vitest';
import { predictPostTypeOverShort } from '../src/reconciliation/predict_post_type_overshort.js';

describe('predictPostTypeOverShort', () => {
  it('Bird Road 2026-05-08: correctly predicts overShort = −$9.99 post-typing', () => {
    // Inputs from the actual dashboard screenshot:
    //   Toast expected deposit:   $535.72
    //   R365 totalDeposit (now):  $0.00 (unentered)
    //   R365 overShort (now):     −$545.71
    //
    // Math:
    //   E_R = 0 − (−545.71) = $545.71  (R365's implied expected cash)
    //   predicted = 535.72 − 545.71 = −$9.99
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    535.72,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    -545.71,
    });

    expect(result.r365ImpliedExpectedCash).toBe(545.71);
    expect(result.predictedOverShortAfterTyping).toBe(-9.99);
    expect(result.willPassStrictZero).toBe(false);
  });

  it('clean row: Toast = R365 expected → predicted overShort = $0 → would pass', () => {
    // Hypothetical clean row where Toast and R365 agree on expected cash:
    //   Toast expected: $319.13
    //   R365 totalDeposit: 0, overShort: −$319.13
    //   E_R = 0 − (−319.13) = $319.13
    //   predicted = 319.13 − 319.13 = $0.00
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    319.13,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    -319.13,
    });

    expect(result.r365ImpliedExpectedCash).toBe(319.13);
    expect(result.predictedOverShortAfterTyping).toBe(0);
    expect(result.willPassStrictZero).toBe(true);
  });

  it('Coral Way 2026-05-08: massive Toast/R365 expected disagreement → predicted residual ≠ 0', () => {
    // Inputs from the Coral Way diagnostic:
    //   Toast expected:         $1,557.07
    //   R365 totalDeposit (now): $0
    //   R365 overShort (now):   −$1,604.63
    //   E_R = 0 − (−1604.63) = $1604.63
    //   predicted = 1557.07 − 1604.63 = −$47.56
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    1557.07,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    -1604.63,
    });

    expect(result.r365ImpliedExpectedCash).toBe(1604.63);
    expect(result.predictedOverShortAfterTyping).toBe(-47.56);
    expect(result.willPassStrictZero).toBe(false);
  });

  it('row with deposit already entered: predicts overShort from new typed value', () => {
    // Manager already entered $300 but needs to be re-typed at $319.13.
    //   D_R = $300, O_R = −$19.13   (R365 says drawer short by $19.13)
    //   E_R = 300 − (−19.13) = $319.13
    //   predicted post-typing $319.13 = 319.13 − 319.13 = $0
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    319.13,
      r365TotalDepositCurrent: 300,
      r365OverShortCurrent:    -19.13,
    });

    expect(result.r365ImpliedExpectedCash).toBe(319.13);
    expect(result.predictedOverShortAfterTyping).toBe(0);
    expect(result.willPassStrictZero).toBe(true);
  });

  it('positive overShort (drawer was over): math is symmetric', () => {
    // Drawer ended up $5 over what register said. Manager hasn't typed deposit.
    //   D_R = 0, O_R = +$5
    //   E_R = 0 − 5 = −$5  (degenerate, but the math holds)
    //   Toast expected $1000, predicted = 1000 − (−5) = $1005
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    1000,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    5,
    });

    expect(result.r365ImpliedExpectedCash).toBe(-5);
    expect(result.predictedOverShortAfterTyping).toBe(1005);
    expect(result.willPassStrictZero).toBe(false);
  });

  it('one cent past the epsilon → fails', () => {
    // toastExpected − E_R = 100 − 100.01 = −0.01.  |−0.01| > 0.005 → fail.
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    100,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    -100.01,
    });
    expect(result.predictedOverShortAfterTyping).toBe(-0.01);
    expect(result.willPassStrictZero).toBe(false);
  });

  it('exact zero predicted → passes (and -0 is normalized to +0)', () => {
    // Toast and R365 agree exactly: predicted = 0.
    const result = predictPostTypeOverShort({
      toastExpectedDeposit:    100,
      r365TotalDepositCurrent: 0,
      r365OverShortCurrent:    -100,
    });
    expect(result.predictedOverShortAfterTyping).toBe(0);
    expect(Object.is(result.predictedOverShortAfterTyping, -0)).toBe(false);
    expect(result.willPassStrictZero).toBe(true);
  });
});
