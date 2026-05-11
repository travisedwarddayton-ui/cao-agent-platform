// Pure mathematical prediction: what will R365's overShort be AFTER the
// platform types the Toast-derived deposit value into the form?
//
// R365 auto-computes overShort = totalDeposit − expectedCash, where
// expectedCash is R365's own internal view (synced from Toast Connect Tool
// using R365's formula, which can differ slightly from ours).
//
// We can recover R365's expectedCash from the current state by
// rearranging:
//
//     overShort_now = totalDeposit_now − E_R
//     ∴ E_R = totalDeposit_now − overShort_now
//
// and predict the post-typing residual:
//
//     overShort_after = D_T − E_R
//                     = D_T − totalDeposit_now + overShort_now
//
// where D_T is the Toast-derived expected deposit the platform will type.
//
// Inputs and the result are all in dollars. The LangGraph's verifyGrid
// rejects |overShort_after| > $0.005, so callers should treat anything
// rounding to ≥ $0.01 as a refusal predictor.

export interface PredictPostTypeInput {
  /** Toast-derived expected deposit the platform will type into R365. */
  toastExpectedDeposit:    number;
  /** R365's currently-entered totalDeposit (0 when unentered). */
  r365TotalDepositCurrent: number;
  /** R365's currently-displayed overShort (negative = drawer short). */
  r365OverShortCurrent:    number;
}

export interface PredictPostTypeResult {
  /** What R365 will recompute overShort to immediately after typing. */
  predictedOverShortAfterTyping: number;
  /** R365's implied expectedCash, derived from current state. */
  r365ImpliedExpectedCash:       number;
  /** Will the LangGraph's verifyGrid accept this row post-typing? */
  willPassStrictZero:            boolean;
}

const STRICT_ZERO_EPSILON = 0.005;   // half a cent — same threshold the graph uses

export function predictPostTypeOverShort(input: PredictPostTypeInput): PredictPostTypeResult {
  const { toastExpectedDeposit, r365TotalDepositCurrent, r365OverShortCurrent } = input;

  // R365's implied expectedCash from the current state.
  const r365ImpliedExpectedCash = r365TotalDepositCurrent - r365OverShortCurrent;

  // What R365 will compute after we type the new deposit.
  const predictedOverShortAfterTyping = toastExpectedDeposit - r365ImpliedExpectedCash;

  // Round to the same precision the graph uses to avoid float drift.
  // Normalize -0 → 0 — JS's signed zero has no accounting meaning.
  const rounded    = Math.round(predictedOverShortAfterTyping * 100) / 100;
  const normalized = rounded === 0 ? 0 : rounded;

  return {
    predictedOverShortAfterTyping: normalized,
    r365ImpliedExpectedCash,
    willPassStrictZero:             Math.abs(normalized) <= STRICT_ZERO_EPSILON,
  };
}
