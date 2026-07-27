# Reconcile hardening: engineering plan

**Date:** 2026-07-27 · **Branch:** `feat/winin-rpa-clipboard-read` → lands on `main`
**Scope:** close the gaps found today, in risk order, each with a code-level design and a
verification that fails if the fix is wrong.

Ordering principle: **money-correctness first, then visibility, then efficiency.** A gap that
can move or mis-record money outranks one that wastes session time. Within a tier, anything
that makes a failure *visible* comes before anything that makes it *rarer* — today proved that
an invisible failure survives for weeks while a loud one is fixed in an hour.

---

## Tier 0 · Standing invariants (enforced by `ops/golden_check.sh`)

Every fix below must leave these true. The check runs before a drain and fails loudly.

| # | Invariant | Why it exists |
|---|---|---|
| 1 | No uncommitted code under `src/` or `ops/` | the mirror-only regression changed production from an uncommitted edit |
| 2 | HEAD landed on `origin/main`, not behind | no shared baseline to diff a regression against |
| 3 | Exactly one reconciler scheduled | two writers, two key formats, 332 broken claims |
| 4 | Kill-switch read from disk, never assumed | memory has been wrong in both directions |
| 5 | Failed scrapes recorded `ok=0` | `ok=1` on all 582 rows meant no success denominator |
| 6 | Page advance confirmed, not assumed | fixed-pitch clicking truncated every scrape at 30 rows |

---

## Tier 1 · Money-correctness (blocks arming)

### M-1 · `pre_post_sync` is OFF, so the duplicate gate reads a stale mirror

**Evidence.** `_prepost_sync_enabled()` (`deposit_subgraph.py:910`) reads `WININ_PREPOST_SYNC`,
which is absent from `.env`, so `pre_post_sync` returns at line 966 as a pass-through.
`check_no_duplicate` therefore reasons over a mirror up to 5 minutes stale. That is the exact
mechanism of the 2026-07-22 double-deposits (Hector / Manuel / Luis): an employee's manual
credit posted minutes earlier was invisible, and the bot credited on top.

**Why it is safe to enable now.** The node performs a *read* (live per-customer balance-history
scrape). Its failure mode is already correct: when enabled and the sync fails it FAILS CLOSED.
The reason it was staged off was scrape unreliability — which is what today's pagination and
focus fixes addressed (30 rows → 70, advance confirmed rather than assumed).

**Design.**
- `_prepost_sync_enabled()` default flips to **ON**; `WININ_PREPOST_SYNC=off|0|false` remains an
  explicit escape hatch. Default-safe rather than default-fast.
- No change to the node body: it already fails closed.

**Verification.**
- unit: flag unset → node performs the sync (not a pass-through).
- unit: sync raises → `state['error']` set, `post_deposit` unreachable, nothing posted.
- unit: `WININ_PREPOST_SYNC=off` → pass-through preserved (rollback path proven).

### M-2 · Two names for the deposit cap; the configured one is ignored

**Evidence.** `config.py:86` reads `WININ_MAX_DEPOSIT_AMOUNT` (`.env` sets `5000`). The gate that
actually blocks the click (`deposit_subgraph.py:855`) reads `WININ_MAX_DEPOSIT`, unset, default
`500.0`. The enforced cap is **$500**; the configured value is decorative.

**Design — deliberately NOT a silent unification.** Renaming the gate to the canonical variable
would raise the enforced cap 500 → 5000 in one commit. Loosening a money limit is the user's
decision, never a refactor side-effect. So:
- add a golden check that **fails** when the configured cap and the enforced cap disagree, and
  reports both numbers;
- log the effective cap at graph build;
- surface the choice to the user and unify only on an explicit answer.

**Verification.** golden check fails today (5000 ≠ 500) and passes once they agree.

### M-3 · 332 credits are claimable twice (1:1 broken)

**Evidence.** `reconciled_ref` exists in two formats: `phone:txn` (407, RPA, all `finished`) and
bare `txn` (384, one-off `reconcile.py` batch at 2026-07-25 19:00, of which **332 are still
`is_reconciled='false'`**). `_read_candidates` filters `is_reconciled != 'finished'`, so those
332 credits are still offered to the matcher. Consequence is not a double *post* — it is a false
"already done": deposit B matches a credit belonging to deposit A, B is marked reconciled, and
B's real money is never posted.

**Design — two parts, data and defence.**

*(a) Backfill,* `ops/backfill_credit_claims.py`:
1. read `sportsbook_emails` where `reconciled = true` and `reconciled_ref` is not null;
2. normalise each ref: `phone:txn` → as-is; bare `txn` → resolve against `iwcs_ledger` by
   `transaction_id` (all 384 resolve today) → `row_key`;
3. report every pairing and refuse on ambiguity (a `txn` matching more than one row_key);
4. `--apply` sets those credits `is_reconciled='finished'` and rewrites the email ref to
   `row_key`. **Dry-run by default**; additive `merge_insert` only, no deletes (no-drop rule).

*(b) Defence in depth,* `reconcile_reader._read_candidates`: exclude credits already referenced
by ANY reconciled email, not only those flagged `finished`. Costs one extra read per customer
and makes the invariant hold even if the two stores desync again.

**Verification.**
- dry-run prints 332 pairings, 0 ambiguous, before anything is written;
- post-apply audit: dangling refs → 0, orphans → 0 (the audit already run today);
- unit: a credit referenced by a reconciled email is NOT returned as a candidate even when its
  `is_reconciled` is `'false'`.

---

## Tier 2 · Visibility (a wrong status is worse than a slow one)

### V-1 · `needs_review` renders as `outstanding`, and is not even persisted

**Evidence.** `analytics.py:275` — `"status": "done" if done else "outstanding"`. There is no
third value. Worse, a hold is never written to the email row at all, so the distinction does not
exist in the data: two consecutive cron ticks reported `needs_review: 2` then `outstanding: 2`
for the same deposits and the UI showed both identically. The status that demands human
attention is the one that looks most routine.

**Design.** Do not evolve the `sportsbook_emails` schema (additive-only rule, and a new column on
a live table is a bigger change than this needs). Instead:
- new lakehouse table **`CAO.winin_deposit_holds`** — `message_id` (key), `phone`,
  `amount_cents`, `reason`, `run_id`, `at`. Written by `hold_for_review` via `merge_insert`,
  cleared when the deposit later reconciles.
- `finance_today()` LEFT JOINs it: `done` → `needs_review` (hold present) → `outstanding`.
- frontend renders three states, hold reason in the row.

**Verification.** unit on the status derivation for all three cases; a hold written by a live run
appears as `needs_review` in `/finance-today`.

### V-2 · No acceptance harness

`ops/sync_acceptance.py` asserting A1–A7 from `IWCS_SYNC_GAP_ANALYSIS_20260727.md` §5 over a
sample: ≥95% of attempts return ≥1 row, clean ≥85%, depth recorded, every attempt writes a
record, re-run idempotent. Exit non-zero on breach.

---

## Tier 3 · Efficiency and coverage

### E-1 · The same customer is fully re-scraped once per queue item

**Evidence.** `7874661915` was scraped three times in one run (10:32, 10:36, 10:38), ~3 min each,
because it had four outstanding deposits. On a 1,072-customer queue this is the dominant cost.

**Design.** `IwcsDepositReader` gains a per-instance freshness cache: `_scraped_at[phone]`; a
scrape is skipped when the customer was scraped within `WININ_SCRAPE_TTL_S` (default 900s, and
always within the same run). Candidates are still read fresh from the mirror the earlier scrape
wrote, so correctness is unchanged — this removes a redundant *read*, not a check.

**Verification.** unit: two items, same phone, one scrape, both still get candidates.

### E-2 · No high-water incremental (G-03)

Split the scrape into **backfill** (wide `date_from`, walk to exhaustion, once per new customer)
and **tail** (default window, customers with recent deposits), driven by a per-customer
high-water mark from `iwcs_ledger_scrapes`.

### E-3 · Is 7 pages the end? (G-19)

Two scrapes stopped at `pages_walked=7` while the pager showed 10 links. IWCS is newest-first so
this cannot hide recent rows, but it bears on history depth. Settle empirically against a
customer with a known transaction count before claiming full-depth capture.

---

## Tier 4 · Hygiene

- **H-1** `sportsbook-analytics/reconcile.py` refuses to run without `WININ_ALLOW_BATCH_RECONCILE=1`,
  with a header explaining it is a one-shot tool that created the M-3 residue.
- **H-2** bind-mount the lakehouse into the `winin-worker` container (writes currently fail
  silently there; only the host path works).
- **H-3** G-06 quarantine re-read policy; **H-4** G-07 `tx_class` normalisation at store time.

---

## Sequencing

```
M-1 ─┐
M-2 ─┼─ independent, land together (money gates + the check that guards them)
M-3 ─┘   M-3(a) dry-run MUST be reviewed before --apply
V-1 ── depends on nothing; unblocks reading the queue correctly
E-1 ── depends on nothing; makes the backfill affordable
V-2 ── after E-1 (harness measures the fixed pipeline)
E-2, E-3, Tier 4 ── follow
```

**Gate to arming (`WININ_EXECUTE_ENABLED=true`):** M-1, M-2 and M-3 all closed, golden check
green, and V-1 live so a hold is visible to whoever is watching.
