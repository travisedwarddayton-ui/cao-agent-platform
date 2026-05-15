// Strict-zero epsilon for the Uber reconciliation graph.
//
// Mirrors the WININ_STRICT_ZERO_EPSILON pattern from winin/deposit-graph.ts
// but with an Uber-scoped env var so the two workflows stay independent.
// Half-cent default — float-rounding tolerance, NOT an accounting tolerance.
//
// (The /Diff "soft cap" that used to live here was dropped 2026-05-15 per
//  Travis's directive: it was redundant with gate_diff_sign_drift, which is
//  a more principled upstream-change detector. Strict-zero on the deposit
//  total is the only gate the books need — same philosophy as DSS overShort.
//  See [[pattern-strict-zero-with-sanctioned-diff-residual-line]] update.)

export function uberStrictZeroEpsilon(): number {
  const v = Number(process.env.UBER_STRICT_ZERO_EPSILON);
  return Number.isFinite(v) && v >= 0 ? v : 0.005;
}
