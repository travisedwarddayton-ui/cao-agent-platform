# Unified deposit pipeline (sync + write) — LangGraph execution plan

Merge the reconcile loop and the write into ONE per-deposit graph, where the
**live-scan detection is the write gate**. Same graph runs sync-only (no money) or
write, from one switch. Reuses two proven pieces: `reconcile_subgraph` (detection,
validated 18/20 live + 6/6 offline) and `deposit_subgraph` (post, validated 7 live
2026-07-22). Local OCR throughout; verify-before-persist.

## Files

- **NEW** `src/winin_worker/deposit_pipeline.py` — the unified graph. REUSES the
  reconcile nodes (`guard_idempotency`, `targeted_read`, `select_and_mark`) and adds
  the router + write nodes. `reconcile_subgraph.py` stays pure read-only (still used
  for the sync-only path and its tests).
- **EDIT** `src/winin_worker/reconcile_reader.py` — `read_deposits()` returns
  `{found, candidates}` (or set `customer_found` on state) so the write branch can
  refuse to post to a customer IWCS did not resolve.
- **NEW** `ops/deposit_pipeline_run.py` — live entry; `WININ_EXECUTE_ENABLED` gates
  the write branch; `--limit`, `--day`, dry-run default.
- **NEW** `tests/test_deposit_pipeline.py` — unit + integration (offline, fakes).

## State (extends ReconcileState)

```
inputs:    message_id, phone, amount_cents, ath_clock, expected_name, note
injected:  reader, store, email_store, deposit_graph (fake in tests), page
derived:   candidates, customer_found, matched, picked_row_key, uncertain,
           posted_ref, outcome, error
config:    execute_enabled  (WININ_EXECUTE_ENABLED, read once at graph entry)
```

## Nodes

1. `guard_idempotency`  (reuse) — email already reconciled OR posting-ledger claim → `already`.
2. `targeted_read`      (reuse+ext) — LIVE scan (search+scrape), upsert `iwcs_ledger`, set `candidates` + `customer_found`.
3. `select_and_mark`    (reuse) — `select_match` (amount + ATH-time + not_before) → matched? mark row `in_progress`.
4. `classify_uncertain` (NEW) — if not matched: `uncertain = store.find_uncertain_deposit(...)` (G2 signal).
5. `route`              (NEW, conditional) — see below.
6. `post_deposit`       (NEW) — build deposit-state, `deposit_graph.invoke`; capture `ledger_ref`/`error`.
7. `persist_posted`     (NEW) — ensure new credit mirrored to `iwcs_ledger`, set `finished`, flip email w/ `ledger_ref` → `posted`.
8. `mark_reconciled`    (= reconcile finalize matched path) → `reconciled`.
9. `mark_outstanding`   (NEW) — no-match, execute OFF: leave queued → `outstanding` (the sync-only / dry-run result).
10. `hold_for_review`   (NEW) — ambiguous → `needs_review`, NEVER writes.
11. `finalize`          (terminal) — stamp `outcome`.

## Routing (the safety core) — after `classify_uncertain`

```
matched                         -> mark_reconciled          # already posted: skip write, sync ledger
error                           -> finalize(error)          # scrape/session failed
NOT customer_found              -> hold_for_review          # no account to credit -> never post
uncertain (non-empty)           -> hold_for_review          # G2 fail-closed on unverifiable same-amount credit
not matched, NOT execute_enabled-> mark_outstanding         # SYNC-ONLY / P2: would-write, but no money
not matched, execute_enabled    -> post_deposit             # live-confirmed not-there -> WRITE
post_deposit: ledger_ref        -> persist_posted -> posted
post_deposit: error/no ref      -> finalize(error)          # fail closed; email NOT flipped, no false 'posted'
```

**Confidence to write** = scrape succeeded (no error) AND `customer_found` AND no clean
match AND no uncertain match. Anything less → hold. The write only fires immediately
after a clean live "not there", and `deposit_subgraph` then runs its OWN precheck
(2nd `pre_post_sync` + `check_no_duplicate`) before the single click — two independent
live looks before a dollar moves (kept for the first live writes; de-dup later).

## Idempotency (triple)

1. `guard_idempotency` — email `reconciled` flag.
2. posting-ledger claim (`posting_ledger.sqlite3`) inside `deposit_subgraph`.
3. live `select_match` detection (the primary gate).

## Test strategy (layered; L1-L3 are offline / no-money and run NOW)

**L1 — unit (fakes, no graph):**
- `route` predicate: every branch (matched, error, not-found, uncertain, no-exec, exec).
- `post_deposit`: fake `deposit_graph` → `{ledger_ref}` ⇒ posted; `{error}` ⇒ error, email NOT flipped.
- `persist_posted`: sets `finished` + flips email w/ ref ONLY on success.
- fail-closed: scrape error / uncertain / not-found ⇒ no post.
- idempotency: already-reconciled ⇒ skip; posting claim ⇒ skip.

**L2 — integration (compiled graph, injected fakes):** 6 scenarios end-to-end →
already-posted⇒`reconciled`, outstanding+exec⇒`posted`, outstanding+no-exec⇒`outstanding`,
uncertain⇒`needs_review`, not-found⇒`needs_review`, deposit-error⇒`error` (no flip).

**L3 — sync-only LIVE (no money, real data):** run `deposit_pipeline_run.py` with
`WININ_EXECUTE_ENABLED=false` over today's real deposits. Assert the 6 already-posted
⇒ `reconciled` (detected), any fresh ⇒ `outstanding` (would-write, didn't). This is P2,
now covering the full router on real IWCS data.

**L4 — single live WRITE (money, in-window, supervised):** flip execute, ONE
genuinely-outstanding deposit, human-click gated → readback journal ID → assert credit
in `iwcs_ledger` + `is_reconciled=finished` + email flipped. Then the next, one at a time.

**L5 — regression:** existing reconcile (23) + deposit + safety suites stay green.

## Rollout gates
L1+L2 (offline) → L3 (no money, real data, must be 100% correct classification) →
L4 (one deposit, supervised, in-window, explicit go) → batch of outstanding.
