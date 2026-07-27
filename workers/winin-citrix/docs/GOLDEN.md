# GOLDEN — verified-good state of the winin reconcile pipeline

**Most recent golden: 2026-07-27 (tag `golden-2026-07-27.2`).** This file records the last
state that passed every check with evidence attached. If something breaks later, this is the
state to diff against.

*Supersedes `golden-2026-07-27` (the morning tag). Since then: all three money-path
prerequisites closed, golden checks 9 -> 10, and two silent failure modes found and fixed.*

Verify any claim below by running `ops/golden_check.sh` (no `--warn` — it exits non-zero on
drift) and `ops/replay_verify.py 400 5000`.

---

## What was green

| Check | Result |
|---|---|
| `ops/golden_check.sh` | **12 / 12 pass** |
| Test suite (`--ignore=tests/test_http_server.py`) | **780 passed, 1 skipped** |
| `ops/replay_verify.py` — 757 historical reconciliations | **99.74% rule-correct (755/757)** |
| Live reconcile, today's queue | **3 of 4 settled** (1 genuinely uncredited in IWCS) |
| Gmail coverage | **625 of 636 matched; all 11 excluded are non-deposits** |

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

All three money-path prerequisites are now CLOSED:
1. holds recorded with reasons (`CAO.winin_deposit_holds`);
2. an operator brake that works mid-run (PAUSE / NOWRITE, checked per deposit);
3. page identity asserted at the money click (`assert_ready_to_post`).

Still open, and NONE of it is a build — it is judgement:
- **REFUNDS ARE INVISIBLE.** Measured 2026-07-27: 2 ATH refunds in 7 days, ingested by
  nothing. The ledger treats a deposit request as permanent, so a refunded payment still
  reads as payable — and armed, the pipeline would post real money against it while every
  gate passed, because the customer is real, the amount is right, and there genuinely is no
  matching credit. Every gate asks *"has this been paid?"*; none asks *"should this still be
  paid?"* This is the sharpest remaining money risk.
- The account-identity assertion is audit-only; it needs a phone→account map to fire.
- No per-deposit cap (owner decision) — a mis-parsed amount is not circuit-broken.
- SLA: detection is ~3 min, but nothing can PAY. A deposit at 10:00 AM PR sat 18 minutes
  against Carlos's stated "5, 10 minutes max" because posting is disarmed and out of window.

## The twelve invariants, and the failure each one remembers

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
10. **Deployed artifacts match the repo** — the launcher copied the Gmail fetcher into the
    container ONLY IF MISSING, so repo edits never deployed and a stale version ran
    indefinitely. Check 1 catches uncommitted code on disk; it structurally cannot see code
    that is committed but never shipped.
11. **Host egress path is reported** — the winin tunnel died twice after 143 and 325
    minutes; the cause was Proton VPN flapping *underneath* it, which pppd can only
    report as a dead link. A drop should have a visible correlate, not cost hours.
12. **Both deposit classifiers agree** — the money path (`_is_deposit`) and the LOB
    dashboard (`analytics._cat`) had drifted to disagree on `down Account`, an OCR
    transposition of a REVERSAL that the money path was calling a deposit. The test
    pins today's vocabulary; this check re-derives agreement over the live lake,
    because IWCS keeps inventing spellings and a new one would sail past a green suite.

### G-07 closed, and the fix that was deliberately NOT made

The obvious repair was a stored `tx_class` column written at scrape time. Rejected: a
derived value frozen at write time never applies to rows already in the lake, so every
later correction silently splits the table into pre-fix and post-fix halves. That exact
anti-pattern was corrected three separate times on 2026-07-27 (refunds parse on read,
the mirror shape check runs on read, the account map resolves on read). Classification
stays derived; check 12 and `tests/test_shared_deposit_class.py` keep the two
derivations honest instead.

Also found while closing it: `tx_type` does not tell you which way money moved.
`Account return` is a $125 DEBIT across 5 rows, `Account movil return` a $25 CREDIT.
Same word, both directions — so neither classifier may be trusted alone to decide that
money moved. Both consumers gate on the credit/debit columns; the test says so out loud
to stop a future caller from assuming otherwise.

## Restoring this state

```bash
git checkout golden-2026-07-27.2
cd workers/winin-citrix
./ops/golden_check.sh                  # must exit 0
./.venv/bin/python -m pytest tests/ -q --ignore=tests/test_http_server.py
./.venv/bin/python ops/replay_verify.py 400 5000   # must report >99%
```

`.env` is deliberately untracked; `WININ_EXECUTE_ENABLED` must be re-checked by hand after any
checkout, never assumed.
