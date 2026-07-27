# GOLDEN — verified-good state of the winin reconcile pipeline

**Most recent golden: 2026-07-27.** This file records the last state that passed every
check with evidence attached. If something breaks later, this is the state to diff against.

Verify any claim below by running `ops/golden_check.sh` (no `--warn` — it exits non-zero on
drift) and `ops/replay_verify.py 400 5000`.

---

## What was green

| Check | Result |
|---|---|
| `ops/golden_check.sh` | **9 / 9 pass** |
| Test suite (`--ignore=tests/test_http_server.py`) | **686 passed, 1 skipped** |
| `ops/replay_verify.py` — 757 historical reconciliations | **99.74% rule-correct (755/757)** |
| Live today-queue reconcile | **2 / 2 settled** |

Replay breakdown:

```
619  81.8%  compliant, same as history
113  14.9%  correct refusal — the historical credit fails a trust/class gate
 23   3.0%  compliant, different credit, both valid
  2   0.3%  disagreement — late human posts (35h and 18h after the ATH email)
```

## What golden does NOT mean

**No money has moved.** `WININ_EXECUTE_ENABLED=false` throughout. The 99.74% validates one
decision — *"is this deposit already credited?"* — and exercised **zero posts**. The money leg
(form fill, the single irreversible click, journal read-back, balance verification) has ~7
live posts total, all from 2026-07-22, and is NOT covered by this number.

Still open before a supervised first post:
- **Item 3** — the Adjust-balance form does not assert page identity before typing
  (`grep page_state src/winin_worker/deposit_subgraph.py` → 0).
- The account-identity assertion is audit-only; it needs a phone→account map to fire.
- No per-deposit cap (owner decision 2026-07-27) — a mis-parsed amount is not circuit-broken.

## The nine invariants, and the failure each one remembers

1. **No uncommitted production code** — an uncommitted edit turned reconciliation mirror-only
   and returned 0 for 11 hours.
2. **Work landed on `origin/main`** — `main` sat 119 commits / 2 months behind, so there was no
   baseline to diff a regression against.
3. **Exactly one reconciler scheduled** — two writers in two key formats left 332 credits
   claimable twice.
4. **Kill-switch read from disk** — memory has been wrong about it in both directions.
5. **Failed scrapes recorded `ok=0`** — `ok=1` on all 582 rows meant no success denominator.
6. **Page advance confirmed** — a fixed-pitch pager capped every scrape at 30 rows while
   reporting success (318 of 582 identical).
7. **Live pre-post duplicate sync active** — with it off, the duplicate gate reads a stale
   mirror; that is the 2026-07-22 double-deposit.
8. **One deposit cap, stated** — two variable names meant the configured number was decorative.
9. **Write window enforced** — a customer commitment, not a convention: Carlos asked for it
   directly ("just have the bot stop at six").

## Restoring this state

```bash
git checkout golden-2026-07-27
cd workers/winin-citrix
./ops/golden_check.sh                  # must exit 0
./.venv/bin/python -m pytest tests/ -q --ignore=tests/test_http_server.py
./.venv/bin/python ops/replay_verify.py 400 5000   # must report >99%
```

`.env` is deliberately untracked; `WININ_EXECUTE_ENABLED` must be re-checked by hand after any
checkout, never assumed.
