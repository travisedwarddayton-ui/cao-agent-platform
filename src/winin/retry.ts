// Reusable Pattern A retry helper — 3× attempts with exponential backoff,
// matching the V2 pattern shipped on CAO's `complete_audit` (commit 4cba771)
// and Winin's `complete_audit` node.
//
// Extracted 2026-05-14 so Pattern A can be applied uniformly across the
// deposit-ingest graph + deposit-graph infrastructure nodes per Travis's
// retry-inventory review.
//
// ── When to use ──────────────────────────────────────────────────────────────
//
//   ✅ Mongo writes/reads (transient connection / replica blips)
//   ✅ Network connects (VPN, Citrix, IWCS session launch)
//   ✅ External-API reads (Gmail label modify, IWCS DOM reads)
//
// ── When NOT to use ──────────────────────────────────────────────────────────
//
//   ❌ External-state-writing operations whose failure modes are ambiguous
//       (e.g. IWCS form submit — retrying could double-charge). Recovery is
//       post-condition verify, not retry.
//   ❌ Semantic comparisons (name mismatch, balance drift, coherence mismatch)
//       — retrying just re-confirms the same answer.
//   ❌ Config / gate checks (operator memo unset) — retry won't set the env.
//
// For the conditional cases (transient OK, semantic NOT), pass a
// `shouldRetry` predicate that returns false when the error indicates a
// semantic problem.

export interface RetryOpts {
  /** Total attempts, including the first try. Default 3. */
  attempts?:      number;
  /** Base backoff in ms (the wait BEFORE attempt 2). Default 200ms. */
  backoffMs?:     number;
  /** Multiplier between attempts. Default 3 (200ms → 600ms → 1800ms). */
  backoffFactor?: number;
  /** Tag for the log line so multiple-call-site failures are traceable. */
  label?:         string;
  /** Predicate: should this error trigger a retry? Default = retry everything.
   *  Return false for semantic failures (name mismatch, coherence drift,
   *  status-already-terminal) so they fast-fail. */
  shouldRetry?:   (err: any, attempt: number) => boolean;
}

/**
 * Run `op` up to `attempts` times with exponential backoff between attempts.
 *
 * Resolves to `op`'s return value on the first successful attempt.
 * Throws the last error if all attempts fail OR if `shouldRetry` returns
 * false on a thrown error (semantic fast-fail).
 *
 * Safe under our single-threaded Node model — no shared state, no
 * concurrent invocations of the same op object.
 */
export async function retryWithBackoff<T>(
  op:   () => Promise<T>,
  opts: RetryOpts = {},
): Promise<T> {
  const attempts      = opts.attempts      ?? 3;
  const backoffMs     = opts.backoffMs     ?? 200;
  const backoffFactor = opts.backoffFactor ?? 3;
  const label         = opts.label ? ` ${opts.label}` : '';
  let lastErr: any = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await op();
    } catch (err: any) {
      lastErr = err;
      // Semantic fast-fail: if the caller says this error class shouldn't
      // retry, bubble it out immediately (no backoff, no further attempts).
      if (opts.shouldRetry && !opts.shouldRetry(err, attempt)) {
        throw err;
      }
      console.error(`[winin-retry${label}] attempt ${attempt}/${attempts} failed: ${err?.message ?? err}`);
      if (attempt < attempts) {
        const wait = backoffMs * Math.pow(backoffFactor, attempt - 1);
        await new Promise(r => setTimeout(r, wait));
      }
    }
  }
  throw lastErr;
}
