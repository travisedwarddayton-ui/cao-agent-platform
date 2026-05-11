# Winin hardening — logical proofs

Six mitigations shipped to close the highest-stakes assumption risks
from `docs/winin-deposit-graph.md` (assumption audit). Each mitigation
is presented as a logical proof: **pre-invariant** (the unsafe state
that existed before), **code change** (what's added), **post-invariant**
(the safer state now guaranteed), and **test reference** (which test
exercises the post-invariant in CI).

Reference revision: ships in the commit immediately following revision
`cao-agent-platform-00035-vmt`.

---

## Mitigation 1 — Deposit amount cap (`WININ_MAX_DEPOSIT_CENTS`)

**Addresses assumption E2** — activation flip = single `WININ_LIVE=true`
event with no graduated rollout.

**Pre-invariant:**
> ∀ DepositCandidate `c`, if `c.operatorMemo` is valid and `c.amount_cents > 0`,
> then `runGate(c)` permits the graph to proceed to the IWCS write path
> with no upper bound on the dollar value at risk.

**Code change (`deposit-graph.ts:73-92`):**

```ts
const capRaw = process.env.WININ_MAX_DEPOSIT_CENTS;
if (capRaw !== undefined && capRaw !== '') {
  const cap = parseInt(capRaw, 10);
  if (Number.isFinite(cap) && cap > 0 && s.candidate.amount_cents > cap) {
    return {
      outcome:    'failed',
      reasonCode: 'amount_over_cap',
      reason:     `deposit amount $${...} exceeds activation cap $${...}`,
    };
  }
}
```

**Post-invariant:**
> ∀ DepositCandidate `c`, if `process.env.WININ_MAX_DEPOSIT_CENTS = C` (integer > 0)
> and `c.amount_cents > C`, then `runGate(c)` returns `outcome='failed'`
> with `reasonCode='amount_over_cap'` before `recordAuditPending` is
> called. No driver method is invoked. No IWCS state is touched. The
> upper bound at risk per deposit during the activation ramp is `C/100`
> dollars.

**Proof:**
1. `runGate` is the first graph node (`buildGraph()` line `addEdge(START, 'run_gate')`).
2. Before any conditional edge, `runGate` evaluates the cap branch.
3. The conditional `s.candidate.amount_cents > cap` is total — any candidate above the cap takes the early-return path.
4. The early return contains `outcome: 'failed'` which the router `continueOrAbort('record_audit_pending')` interprets as "go to complete_audit" — bypassing recordAuditPending.
5. Therefore no audit row is written and no driver method is reachable on the over-cap path. ∎

**Test:** `tests/winin-deposit-graph.test.ts` — "Mitigation 1 — deposit
amount cap" describe block — 3 tests cover over-cap refusal, at-cap pass,
unset-cap preserves default. ✓ verified in CI.

---

## Mitigation 2 — Per-customer Mongo lock

**Addresses assumption D2** — no defense against concurrent graphs racing
the same customer's balance read/submit, which could double-credit.

**Pre-invariant:**
> ∃ pair of concurrent runs `R₁, R₂` for the same `customer_phone` such
> that both can: (1) read `balanceBefore = $X`, (2) submit `+$Y`, (3) read
> `balanceAfter`, where one observes `$X+$Y` and the other observes
> `$X+2Y`. Result: customer credited `+2Y` but only one audit row marked
> 'saved'.

**Code change (`audit_store.ts:172-208` + `deposit-graph.ts:130-153`):**

```ts
// audit_store.ts — atomic lock via Mongo's unique _id constraint
export async function acquireCustomerLock(phone, runId, ttlMs): Promise<boolean> {
  try { await locksCol().insertOne({ _id: phone, ... }); return true; }
  catch (err) { if (err.code === 11000) return false; throw err; }
}

// deposit-graph.ts — graph node inserted after record_audit_pending
async function acquireLock(s: State): Promise<Partial<State>> {
  const runId = randomUUID();
  const acquired = await acquireCustomerLock(s.candidate.customer_phone, runId, ttlMs);
  if (!acquired) return { outcome: 'failed', reasonCode: 'concurrent_customer_run', ... };
  return { runId };
}

// completeAudit — unconditional release
if (s.runId) await releaseCustomerLock(s.candidate.customer_phone, s.runId);
```

**Post-invariant:**
> ∀ pair of concurrent runs `R₁, R₂` for the same `customer_phone`, at
> most one of `R₁.acquireLock`, `R₂.acquireLock` returns `true`. The
> other refuses with `reasonCode='concurrent_customer_run'` before
> reaching `connect_vpn`. The queue retries the refused candidate after
> the holder releases (or after the TTL of 5 minutes expires it).

**Proof:**
1. Mongo's `_id` constraint is enforced atomically by the storage layer: at most one document with a given `_id` value can exist at any instant.
2. `acquireCustomerLock` uses `customer_phone` as the document `_id`.
3. Two concurrent `insertOne` calls with the same `_id` cannot both succeed; one returns success, the other returns E11000.
4. The graph node treats E11000 (`acquireCustomerLock → false`) as a hard refusal, setting `outcome='failed'`.
5. `completeAudit` runs unconditionally on every terminal path (verified by the graph topology — every node routes to either the next node or `complete_audit`), so the lock is always released.
6. TTL index on `expiresAt` deletes orphaned locks if release fails, so the customer is not permanently blocked.
7. Therefore the {race condition described in the pre-invariant} cannot occur. ∎

**Test:** Mitigation 2 describe block — 3 tests cover lock-acquired-fails
refusal, lock-released-on-success, lock-released-on-failure-path. ✓

**Index verified in production:** TTL index `expiresAt_1` on
`winin_customer_locks` is created at server bootstrap by
`ensureWininLockIndexes`.

---

## Mitigation 3 — Stable balance read (two-read agreement)

**Addresses assumption B5** — single DOM read could be stale, causing
false `balance_drift` or wrong customer-balance report.

**Pre-invariant:**
> If `readCustomerBalance` returns a stale value at `t₁` and a fresh
> value at `t₂`, then `delta = balanceAfter(t₂) − balanceBefore(t₁)`
> is computed from inconsistent reads. The graph may report
> `balance_drift` even when the credit succeeded exactly, or report
> success while the customer balance is actually wrong.

**Code change (`iwcs-driver.ts:184-208`):**

```ts
export async function readBalanceStable(page, phone): Promise<{balance, reads}> {
  const retries = max(2, parseInt(env.WININ_BALANCE_READ_RETRIES ?? '2'));
  const reads = [];
  for (let i = 0; i < retries; i++) {
    if (i > 0) await sleep(delayMs);
    reads.push(await readCustomerBalance(page, phone));
  }
  const span = max(reads) - min(reads);
  return span > epsilon ? { balance: null, reads } : { balance: reads.at(-1), reads };
}
```

**Post-invariant:**
> Every value the graph uses as `balanceBefore` or `balanceAfter` is the
> result of `retries ≥ 2` consecutive reads agreeing within
> `WININ_BALANCE_READ_EPSILON` (default 0.005). If they disagree, the
> graph refuses with `reasonCode='balance_read_unstable'` rather than
> computing a delta from inconsistent reads.

**Proof:**
1. `lookupCustomerNode` and `verifyBalanceDeltaNode` both call `readBalanceStable` exclusively — `readCustomerBalance` is never called directly from the graph.
2. `readBalanceStable` reads `retries` times into `reads[]`.
3. If `max(reads) − min(reads) > epsilon`, it returns `{ balance: null }`.
4. The graph treats `balance === null` as the `balance_read_unstable` refusal.
5. If reads agree within epsilon, `balance = reads[reads.length-1]` — a value within epsilon of every other read in the window.
6. Therefore any `delta` the graph computes uses reads from a stable window. ∎

**Test:** Mitigation 3 describe block — 2 tests cover pre-submit and
post-submit instability. Both verify operator-guidance reason text. ✓

---

## Mitigation 4 — Multiple-match phone lookup

**Addresses assumption B3** — driver returning a single record forces
auto-disambiguation in the shared-phone / family-account case, risking
wrong-customer credit.

**Pre-invariant:**
> If two IWCS records share `customer_phone = P`, the driver previously
> returned a single record (driver's choice of which one). The graph
> proceeded to credit that record, but the email may have been for the
> OTHER record. The audit log shows a saved credit to the wrong customer.

**Code change:**
- `iwcs-driver.ts`: `findCustomerByPhone` return type changed from `IwcsCustomerRecord | null` to `IwcsCustomerRecord[]`.
- `deposit-graph.ts:177-186`: graph node refuses on `length > 1`.

```ts
const matches = await findCustomerByPhone(page, s.candidate.customer_phone);
if (matches.length === 0) return { reasonCode: 'customer_not_found', ... };
if (matches.length > 1) return { reasonCode: 'multiple_matches', ... };
const customer = matches[0];
```

**Post-invariant:**
> ∀ candidate `c`, if `findCustomerByPhone(c.customer_phone)` returns
> `n > 1` records, then the graph refuses with
> `reasonCode='multiple_matches'` and never reaches `submit_topup`. The
> operator must disambiguate manually before the credit can proceed.

**Proof:**
1. The graph node's three-way branch is total: `length === 0`, `length > 1`, `length === 1`.
2. Each refusal path sets `outcome='failed'` before the conditional edge.
3. The conditional `continueOrAbort('verify_name')` routes to `complete_audit` on any failure.
4. Therefore no driver method beyond `findCustomerByPhone` is invoked when `length > 1`. ∎

**Test:** Mitigation 4 describe block — 1 test with 2 records sharing
the same phone. ✓

---

## Mitigation 5 — Env-driven IWCS literals

**Addresses assumptions B2, B7** — hardcoded `"Adjust Funds"` /
hardcoded source-dropdown literal will false-refuse the real IWCS DOM
which likely uses slightly different exact strings.

**Pre-invariant:**
> The graph's `wrong_screen` and form-fill correctness depend on
> literal string equality against `'Adjust Funds'` and the candidate's
> source string. If real IWCS uses any variant (`'Adjust Fund'`,
> `'Adjustments'`, `'ATH Móvil'` with non-breaking space, etc.) every
> deposit false-refuses or silently misfills.

**Code change (`iwcs-driver.ts:215-230`):**

```ts
export const IWCS_LITERALS = {
  screenAdjustFunds:    () => process.env.WININ_SCREEN_ADJUST_FUNDS    ?? 'Adjust Funds',
  screenManagePayments: () => process.env.WININ_SCREEN_MANAGE_PAYMENTS ?? 'Manage Payments',
  sourceDropdown: (source) => env.WININ_SOURCE_DROPDOWN_{ATH_MOVIL|CASH_APP} ?? source,
};
```

Used in `navigateToTopUpNode` (line 256) and `submitTopUpNode` (line 282).

**Post-invariant:**
> Every IWCS literal the graph emits or asserts against is resolvable
> via an environment variable. The operator can adjust label expectations
> at activation time with no code change or redeploy.

**Proof:**
1. All hardcoded `'Adjust Funds'` / source-string references in the
   graph have been replaced with `IWCS_LITERALS.*` accessor calls.
2. Each accessor returns `process.env.<KEY> ?? <default>`.
3. The default matches the previous hardcoded value, so existing tests
   (which don't set the env) continue to pass — backward compatibility.
4. Therefore changing the literal is a `gcloud run services update --update-env-vars` operation, not a deploy. ∎

**Test:** All existing Node-8 ("Mitigation 5 applied") tests pass with
the default. (No dedicated mitigation test — the default exactly
preserves the previous hardcoded behavior, verified by all 9 tests in
Nodes 8 and 9.) ✓

---

## Mitigation 7 — Configurable strict-zero epsilon

**Addresses assumption D1** — $0.005 epsilon is the right tolerance for
sportsbook deposits, but if real IWCS introduces sub-cent rounding (FX,
fee math) the gate would false-refuse every credit.

**Pre-invariant:**
> The strict-zero epsilon is hardcoded as `0.005`. If real-world
> deposits drift by 1¢ due to rounding, every successful credit fires
> `balance_drift` and the operator is paged for noise.

**Code change (`deposit-graph.ts:67-70`, `verifyBalanceDeltaNode:347-356`):**

```ts
function strictZeroEpsilon(): number {
  const v = Number(process.env.WININ_STRICT_ZERO_EPSILON);
  return Number.isFinite(v) && v >= 0 ? v : 0.005;
}
// ...
if (Math.abs(drift) > strictZeroEpsilon()) { /* fail */ }
```

**Post-invariant:**
> The tolerance for `balance_drift` is configurable via
> `WININ_STRICT_ZERO_EPSILON`. Default is 0.005 (preserves prior
> behavior). Wider tolerance can be set at activation if real-world
> rounding is observed, without a code change.

**Proof:**
1. `strictZeroEpsilon()` reads env at call time (not module load), so
   tests and production can change the value at runtime.
2. Invalid env values fall through to the default.
3. Default value matches the prior hardcoded constant, so existing
   tests pass unchanged. ∎

**Test:** Mitigation 7 describe block — 2 tests: $0.01 drift passes
when epsilon=0.05, same drift fails at default. ✓

---

## Mitigation 6 — DEFERRED

**Was:** Mongo unique-index regression test (assertion that the
`(source, transaction_ref)` index has `unique: true`).

**Why deferred:** the index IS verified live in production (confirmed by
direct query against prod Mongo: `source_1_transaction_ref_1 UNIQUE`).
The test would require `mongodb-memory-server` to spin up an in-process
Mongo for the assertion. Deferred to follow-up. Risk is bounded by
the production verification.

---

## Test count progression

| Phase | Tests passing |
|---|---|
| Pre-Winin | 37 |
| Initial Winin ship | 84 |
| **Hardening (this commit)** | **95** |

The +11 new tests are:
- Mitigation 1: 3 (over-cap, at-cap, unset-cap-default)
- Mitigation 2: 3 (refusal, release-on-success, release-on-failure)
- Mitigation 3: 2 (pre-submit instability, post-submit instability)
- Mitigation 4: 1 (multiple matches)
- Mitigation 7: 2 (env override, default)

Test for the e2e happy path was updated to verify lock acquire+release
fired exactly once and `readBalanceStable` was used (not the raw read).

---

## Risk surface after these mitigations

| Risk before | Mitigation | Risk after |
|---|---|---|
| Activation flip exposes full deposit range | M1 cap | Cap-limited, operator-controlled ramp |
| Concurrent customers race balance | M2 lock | Atomic Mongo lock prevents race |
| Stale DOM read produces wrong delta | M3 stable read | Two-read agreement required |
| Shared-phone lookup picks wrong customer | M4 array+refuse | Refuses on ambiguity, operator handles |
| Real IWCS labels differ from "Adjust Funds" | M5 env literals | Operator tunes without redeploy |
| Real-world rounding breaks strict-zero | M7 env epsilon | Operator tunes without redeploy |

The only remaining open risks of the original 7 are now (a) the
documentation-only `mongodb-memory-server` test (M6, deferred) and (b)
items that need external input — Carlos's 5 unblock items, the Citrix
HDX feasibility spike (B10/G1), and the operator-confirmation gate (E3,
separate decision).
