# C1 — Live pre-post duplicate gate: root cause + engineering plan (2026-07-25)

DAG node **C1 / WININ-001** "live pre-post duplicate detector (any-actor same-day)",
`fix_staged`, on the critical path to money movement (`E1`). This is the decompose
-to-root-cause + plan for closing it. Read alongside `DEPOSIT_GRAPH_FIXES_20260722.md`.

## What C1 protects against

Posting a deposit that was **already credited** — by us (re-post) or by a human /
other employee ("any-actor same-day"). Concrete live incident (2026-07-22, Carlos
found): an employee's manual credit posted minutes earlier was invisible to
`check_no_duplicate` because the 5-min cron mirror had not re-scraped that customer
yet, so the bot posted a **second** credit. Double-credit = real money lost.

## Current process (as-built), by defense layer

`deposit_subgraph`: … → `pre_post_sync` → `check_no_duplicate` → `normalize_layout` → … → post.

| Layer | Code | Catches | State |
|---|---|---|---|
| Our own re-post | `check_no_duplicate.find_by_ext_reference(ext)` + `posting_ledger.sqlite3` idempotency claim | we write the idempotency key as the IWCS external ref; a mirror row already carrying it ⇒ refuse | **solid** |
| Manual same-amount credit | `iwcs_ledger_store.find_matching_deposit(phone, amount, since_days, not_before, ath_clock)` | a CLEAN same-amount credit to this customer in-window; `not_before` drops credits dated before the deposit (Manuel 07/20-vs-07/22 fix, WININ-001 §14); `ath_clock` drops confidently-different ATH times | **logic solid** (see G2) |
| Mirror staleness | `pre_post_sync` (P3.1) re-scrapes the customer's balance history from **live** IWCS immediately before the gate, so it reasons over CURRENT state | closes the 2026-07-22 failure mode | **BUILT, OFF by default (`WININ_PREPOST_SYNC`), unvalidated-live** (G1) |
| Post-commit backstop | `net-confirm.ts` HOLD if net credit > email-expected | over-credit that slipped the pre-post gate | built, OFF (`WININ_NET_CONFIRM`), post-commit only |

`find_matching_deposit` can't query IWCS's live Balance-history filter directly — its
filter fields don't match the displayed columns (filtering by txn-id/ext-ref returns
"no records", proven 2026-07-22). Hence the mirror-based approach.

## Is C1 still an issue? YES — two open gaps

### G1 — staleness fix is off / unvalidated-live (the known one)
`pre_post_sync` is a pass-through unless `WININ_PREPOST_SYNC` is truthy. With it OFF,
`check_no_duplicate` still reasons over the ≤5-min-stale cron mirror ⇒ the 2026-07-22
double-post mode is **not closed**. So arming money without it is unsafe.

**But the hard part is now de-risked.** `pre_post_sync` → `_live_customer_ledger_sync`
(`deposit_subgraph.py:700`) drives `build_search_graph()` + `build_ledger_scrape_graph()`
— the **exact same two subgraphs** as `reconcile_reader.read_deposits()`, which we ran
**live tonight** (18/20 reconciled, fresh balance-history scrapes for Dayaner & Christian,
0 session errors). The live per-customer same-day scan C1 was "LIVE-BLOCKED" on is
proven working. What remains is activation + one focused validation, not new capability.

### G2 — the gate is blind to non-clean rows (surfaced by this decomposition)
`find_matching_deposit` filters `reconciled = 'clean'`. `iwcs_ledger` today: **clean 2136,
quarantined_math 187, unverifiable 138** — ~13% non-clean. A duplicate credit that
scrapes as `quarantined_math` (balance arithmetic didn't reconcile — often the *shaky-OCR
/ interleaved-transaction* case) or `unverifiable` is **silently ignored** by the gate.
A safety gate must **fail closed on uncertainty**; this one fails open on exactly the
uncertain rows. (Note: `reconciled` = data-quality flag is a *different column* from our
`is_reconciled` = recon-state {false|in_progress|finished}. Same-word collision is itself
a hazard to document.)

## Engineering plan

### P0 — Fix G2: fail-closed on non-clean same-amount candidates (offline, no session)
- `find_matching_deposit`: alongside the clean-row match, run a second query for
  same-`phone` / same-`credit_cents` / in-window rows with `reconciled != 'clean'`.
  Return them tagged `uncertain=True`.
- `check_no_duplicate`: if any clean match ⇒ refuse (unchanged). If **only** uncertain
  matches ⇒ refuse with `needs_review` (not a hard duplicate, but not clearable) — a
  human confirms before that deposit posts. No uncertain + no clean ⇒ pass.
- Keep the existing `not_before` + `ath_clock` refinements on both passes.
- **Tests** (extend `test_ledger.py` / `test_deposit_subgraph.py`): clean dup ⇒ refuse;
  quarantined_math same-amount ⇒ `needs_review` (was: wrongly passed); genuinely-new ⇒ pass;
  `not_before`/ATH-time cases unchanged. All offline.
- Acceptance: new tests green; existing 321 money-safety tests still green.

### P1 — No-money validation harness (offline wiring, runs live in P2)
- New entry `ops/validate_prepost_gate.py` (mirrors `ops/reconcile_forward.py`): for a
  given deposit item it invokes **`pre_post_sync` then `check_no_duplicate` directly**
  with `WININ_PREPOST_SYNC=on`, then **HALTS with the verdict** — it never constructs
  the post nodes, so money cannot move.
- WHY a dedicated harness: the deposit graph's `observe_only` path **returns early from
  both** `pre_post_sync` (`:747`) and `check_no_duplicate` (`:789`), so an ordinary dry
  run *skips the very gate we need to test*. The harness must call the nodes on a real
  `page` outside observe_only.
- Reuse tonight's oracle as ground truth: 18 deposits **known already-posted**
  (`is_reconciled='finished'`, carrying IWCS refs) and 2 **known-outstanding**.

### P2 — Live ground-truth validation (8PM–6AM PR window; NO money)
- Warm `:99`, `WININ_EXECUTE_ENABLED=false`, `WININ_PREPOST_SYNC=on`.
- Run `validate_prepost_gate.py` over the 20:
  - **18 already-posted ⇒ gate must REFUSE** (fresh scrape sees the existing credit) — proves it catches any-actor duplicates on live data.
  - **2 genuine-outstanding ⇒ gate must PASS** (no existing credit) — proves no false-block of owed work.
- **Acceptance: 18/18 refuse, 2/2 pass, 0 session errors.** This *is* the DAG's
  "ONE no-money live validation." On green ⇒ C1 → `done`.

### P3 — Defense-in-depth + consistency checks (with P2)
- Turn ON `net-confirm.ts` (`WININ_NET_CONFIRM`) post-commit HOLD for the first live
  posts — catches an over-credit that slips the pre-post gate.
- Verify read-after-write: `pre_post_sync`'s scrape write to `iwcs_ledger` is flushed
  and visible to `check_no_duplicate`'s subsequent read in the same process; assert a
  freshly-scraped row lands `reconciled='clean'` (when arithmetic ok) and `scraped_at=now`
  (inside `since_days` cutoff). If a legit fresh credit lands non-clean, P0's uncertain
  pass still catches it — the two fixes reinforce.

### P4 — Wire to E1 + document
- `WININ_PREPOST_SYNC=on` becomes a hard precondition for `E1` (live execution). Add to
  the executor preflight (refuse to arm if unset).
- Document the `reconciled` (data-quality) vs `is_reconciled` (recon-state) column split;
  consider renaming the data-quality flag to `dq_state` in a later migration.
- Update DAG: C1 → `done` after P2; note residual dep on **A2** (8h FortiGate session —
  `pre_post_sync` adds a live scrape before every post, extending the live footprint;
  already fails-closed if the session drops mid-flow).

## Risks / kill-switches
- `WININ_DUP_TIME_MATCH=off` — disables ATH-time filtering if OCR corruption of an
  employee note starts dropping genuine duplicates (default on).
- `WININ_PREPOST_SYNC=off` — instant rollback to cron-mirror behavior.
- A2 session stability is `partial`; do not run P2 near the 8h session ceiling.

## Scope note
Money still cannot move at any step here (`WININ_EXECUTE_ENABLED=false`, harness halts
before post nodes). This closes the *detector*; arming execution (E1) is a separate,
explicitly-authorized step, first deposit human-click gated + readback-verified.
