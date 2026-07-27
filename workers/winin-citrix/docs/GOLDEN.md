# GOLDEN — verified-good state of the winin reconcile pipeline

**Most recent golden: 2026-07-27 (tag `golden-2026-07-27.3`).** This file records the last state
that passed every check with evidence attached. If something breaks later, this is the state to
diff against.

*Supersedes `golden-2026-07-27.2` (the afternoon tag). Since then: G-07 closed by making the two
deposit classifiers agree, golden checks 10 -> 12, two more guards that could not fire were
found and fixed, the gap register was reconciled against the code, and the agent prompt was
brought up to date and marked with golden states.*

Verify any claim below by running `ops/golden_check.sh` (no `--warn` — it exits non-zero on
drift) and `ops/replay_verify.py 400 5000`. Nothing here is asserted from memory; each number
was re-measured at the time of tagging.

---

## What is green

| Check | Result |
|---|---|
| `ops/golden_check.sh` | **12 / 12 pass**, exit 0 |
| Test suite (`--ignore=tests/test_http_server.py`) | **780 passed, 1 skipped** |
| `ops/replay_verify.py` — 757 historical reconciliations | **99.74% rule-correct (755/757)** |
| Deposit classifiers agree across the live lake | **3,759 / 3,759 rows** |
| Prompt claims checked against `_is_deposit` | **31 / 31 tx_types, no mismatch** |
| Gmail coverage | **625 of 636 matched; all 11 excluded are non-deposits** |

Replay breakdown (re-run at tag time; the distribution improved as the classifier sharpened —
refusals fell 113 -> 109 and same-as-history rose 619 -> 625):

```
625  82.6%  compliant, same as history
109  14.4%  correct refusal — the historical credit fails a trust/class gate
 21   2.8%  compliant, different credit, both valid
  2   0.3%  disagreement — late human posts (35h and 18h after the ATH email)
```

---

## THE MOST IMPORTANT THING THIS FILE RECORDS

**There is no agent in the loop. Reconciliation is the RPA alone.** This is stated first
because it is the belief most likely to drift, and on a money path a wrong belief here is
expensive.

Proven four ways on 2026-07-27, not asserted:

1. Importing `deposit_pipeline` — the module the cron actually runs — pulls in **zero** LLM
   modules. No `anthropic`, no `openai`, no `vision_agent`.
2. Grepping every reconcile graph for a model call returns one hit, and it is a comment saying
   the opposite: *"no vision_agent/anthropic at import."*
3. Across all **12,435** node executions in `CAO.winin_process_ledger`, `read_backend` is `ocr`
   — 12,435 of 12,435. Not one frame was ever read by a model.
4. Only three graphs have ever run: `search_subgraph`, `ledger_scrape`, `deposit_subgraph`. All
   deterministic LangGraph. No node in the entire recorded history is a reasoning step.

What the agent work actually produced is a **specification**.
`docs/reconcile_agent_prompt_v2.md` encodes the deposit-class rule, the trust rule, the ±5 min
clock, the page shapes and the golden states. Those rules are real and they are enforced — but
by Python written from the same evidence, not by a model reading the prompt at runtime. **No
code loads that file.** That is G-12, and it is a decision, not a defect.

The honest framing: *the historical data taught the rules, the rules are in the RPA, and the
prompt is the written form of those rules waiting for a runtime.*

---

## What golden does NOT mean

**No money has moved.** `WININ_EXECUTE_ENABLED` unset/false throughout. The 99.74% validates
exactly one decision — *"is this deposit already credited?"* — and exercised **zero posts**. The
money leg (form fill, the single irreversible click, journal read-back, balance verification)
has ~7 live posts total, all from 2026-07-22, and is NOT covered by that number.

**n=1 is not evidence.** Every money-path node (`assert_ready_to_post`, `check_no_duplicate`,
`pre_post_sync`, `click_adjust_balance`, `type_amount`, `select_transaction_type`,
`read_balance_before`) reads 100% success in the process ledger — on a single run each. The read
path has thousands of observations behind it; the write path has one. The prompt now says this
out loud so a perfect-looking rate cannot imply a proven write path.

All three money-path prerequisites are CLOSED:
1. holds recorded with reasons (`CAO.winin_deposit_holds`, 4 rows);
2. an operator brake that works mid-run (PAUSE / NOWRITE, checked per deposit);
3. page identity asserted at the money click (`assert_ready_to_post`).

Refunds are **no longer invisible** — the risk recorded in `.2` is closed: `sportsbook_refunds`
holds 24 rows, refreshed hourly by `run_refund_sync.sh` (cron `7 * * * *`), and `refund_guard`
holds any deposit whose payment was returned. Stored RAW and parsed on read, so a parser fix
applies retroactively to every refund ever received.

Still open, and none of it is a build:
- **The account-identity assertion is audit-only** until the phone→account map is populated.
- **No per-deposit cap** (owner decision) — a mis-parsed amount is not circuit-broken.
- **SLA**: detection is ~3 min (email received 17:40:12Z, ingested 17:42:07Z), but nothing can
  PAY. Against Carlos's stated "5, 10 minutes max", the constraint is the write path, not
  detection.

---

## Operational state at the moment of tagging

Recorded because a golden *code* state and a healthy *running* state are different things, and
conflating them is how a stalled queue gets mistaken for a working one.

- **The tunnel is DOWN** (dropped 15:03 UTC; sidecar `exited`, monitor `DEGRADED`). Root cause
  is underneath the tunnel: Proton VPN is the host default egress and a flap re-routes an
  established link, which pppd can only report as a dead link.
- **The reconciler is scheduled and firing every 3 minutes, and skipping every tick** —
  `{"ran": false, "detail": "session_not_warm"}`. That is correct behaviour, not a fault: it
  refuses to poke a dead VPN rather than generating an error storm. 67 successful runs preceded
  the drop.
- **The Gmail poller is healthy and still feeding the queue**, which is why outstanding grows
  while nothing drains it. 12 outstanding for today PR, $283.76, oldest 3h29m.
- Reconnect is **one attempt on explicit human go-ahead**. Not taken.

The all-time outstanding figure (~19,900) is NOT a live backlog: 17,129 are over 30 days old
and 2,572 are 7–30 days, all residue of the 2026-07-25 bulk email backfill. Only ~36 are under
a day old.

---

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
11. **Host egress path is reported** — the winin tunnel died twice after 143 and 325 minutes;
    the cause was Proton VPN flapping *underneath* it. A drop should have a visible correlate,
    not cost hours to reconstruct.
12. **Both deposit classifiers agree** — the money path (`_is_deposit`) and the LOB dashboard
    (`analytics._cat`) had drifted to disagree on `down Account`, an OCR transposition of a
    REVERSAL that the money path was calling a deposit. The test pins today's vocabulary; the
    check re-derives agreement over the live lake, because IWCS keeps inventing spellings and a
    new one would sail past a green suite.

### The recurring failure family, named

Three shapes have accounted for nearly every real defect found. They are listed so they can be
hunted deliberately rather than stumbled on:

- **Signals that are true but operationally empty** — a scrape reporting success while
  truncating; `ok=1` on all 582 rows; generic hold reasons.
- **Guards that exist but cannot fire** — the refund gate with no data behind it;
  `expected_account` with no supplier; the classifier-agreement tests that silently *skipped*
  because pandas was absent from the venv, so the suite reported green while the invariant went
  unchecked; golden check 12 reporting "lakehouse not readable" from a heredoc quoting bug.
- **Vocabulary assumptions written from examples** — `_is_deposit_credit` derived from 29 of 790
  rows; `_is_deposit_reversal` from 3 of 2,295.

None of these were caught by tests, because tests exercise logic, and these live in what a
component *reports* or in a belief the tests themselves share.

### G-07 closed, and the fix that was deliberately NOT made

The obvious repair was a stored `tx_class` column written at scrape time. Rejected: a derived
value frozen at write time never applies to rows already in the lake, so every later correction
silently splits the table into pre-fix and post-fix halves. That exact anti-pattern was
corrected three separate times on 2026-07-27 (refunds parse on read, the mirror shape check runs
on read, the account map resolves on read). Classification stays derived; check 12 and
`tests/test_shared_deposit_class.py` keep the two derivations honest instead.

**`tx_type` does not tell you which way money moved.** Measured across all 3,759 rows:
`Account deposit` is 3 rows and **all three are DEBITS**. `Wd` is a **CREDIT**. `Account` is 339
credits and 4 debits; `Stake` is 2,219 debits and 3 credits. Class and direction are two
separate gates and both must pass. A row is a claimable deposit only if the word set says
deposit **and** `credit_cents > 0`.

**An unresolvable truncation fails closed.** `up` appears twice and is almost certainly `top-up`
with the front eaten by OCR — but both rows carry zero credit AND zero debit, which is what OCR
debris looks like. The classifier rejects it deliberately. Found by checking all 31 tx_types the
prompt claims against the real `_is_deposit`: I had written `up` as a deposit and the code was
right, so the prompt was corrected, not the classifier.

### Golden states of the process itself

From 12,435 node executions in `CAO.winin_process_ledger`:

- **Golden — 100%, with enough runs to mean it:** `scrape_page_1`…`scrape_page_7`, over
  88/86/82/82/20/19/19 runs. Pagination is the only part of the process with a perfect record,
  across 8 distinct page depths — the read-the-page-number-back fix holding.
- **Reliable (94.6–97.9%):** `normalize_layout`, `open_balance_history`, `run_search`,
  `scrape_pages`, `verify_and_store`, `assert_on_search_page`, `classify_landing`,
  `enter_phone`, `init_search`, `verify_result_set`, `retry_on_home_phone`.
- **The two states that actually break:** `verify_match` **60.8%** (365 errors) and
  `open_result_if_list` **73.0%** (252). Together, 60% of all failures — and both are the same
  question, *is this the right customer?*
- The top three error texts are all *"the page was not what we thought it was"*, which is the
  evidence for `read_page()` as step one and for treating `unknown` as *unread*, never *lost*.

## Restoring this state

```bash
git checkout golden-2026-07-27.3
cd workers/winin-citrix
./ops/golden_check.sh                              # must exit 0
./.venv/bin/python -m pytest tests/ -q --ignore=tests/test_http_server.py
./.venv/bin/python ops/replay_verify.py 400 5000   # must report >99%
```

`.env` is deliberately untracked; `WININ_EXECUTE_ENABLED` must be re-checked by hand after any
checkout, never assumed.
