# Gap analysis: IWCS → `CAO.iwcs_ledger` sync

**Date:** 2026-07-27 · **Scope:** the read-only sync that drives the Citrix RPA, reads the
Balance-history grid by OCR, and lands rows in the lakehouse `iwcs_ledger` table.
**Why this capability:** `iwcs_ledger` is the *output* of the RPA+OCR process. A correct,
complete, current mirror is the single artifact that proves navigation (RPA) and perception
(OCR) work together, and it is the substrate every downstream gate stands on: the double-post
detector, the D2 reconciliation join, and the Finance ledger view.

Everything below is measured from the live box and the on-disk code, not from memory.

---

## 1. As-built chain

| Step | Component | Evidence |
|---|---|---|
| Trigger | `*/5 * * * *` cron | `ops/run_ledger_sync.sh`, crontab |
| Session guard | `flock -n` on shared `.sync.lock`, netns-enter into the VPN container | `run_ledger_sync.sh:19-23` |
| Customer list | Mongo `winin_customers` via `docker exec` into the agents container | `ops/ledger_sync_cron.py:41-60` |
| Per customer | `POST /ledger/sync` | `ops/ledger_sync_cron.py:88` |
| RPA: locate | `build_search_graph()` → customer details page | `http_server.py:3196` |
| RPA: navigate | `open_balance_history` (fixed click `(716,269)`, OCR fallback) → `run_search` (tick Show balances, Search) | `ledger_scrape_subgraph.py:106-190` |
| OCR: perceive | `parse_ledger_table` — `image_to_data` tokens assigned to header-anchored column bands | `ledger_parse.py:1-40` |
| Trust gate | `verify_running_balance` (current == prev + credit − debit) → `clean` / `quarantined_math` | `ledger_scrape_subgraph.py:250` |
| Persist | `merge_insert` on `account:transaction_id` into `CAO.iwcs_ledger` (+ `iwcs_ledger_scrapes` run record) | `iwcs_ledger_store.py` |
| Evidence | every results page screenshot → `CAO.winin_process_ledger`, never deleted | `ledger_scrape_subgraph.py:66-90` |

## 2. Measured current state

| Metric | Value | Source |
|---|---|---|
| `iwcs_ledger` rows | 3,312 | lakehouse |
| Distinct customers mirrored | **92** | lakehouse |
| Distinct phones in the deposit queue | **1,077** (1,072 with outstanding) | `sportsbook_emails` |
| Coverage | **8.5%** of queue phones | derived |
| Clean / quarantined / unverifiable | 2,935 (88.6%) / 182 (5.5%) / 195 (5.9%) | lakehouse |
| Credit rows mirrored | 1,112 (979 clean) | lakehouse |
| Rows per customer (median / mode) | 30 / **exactly 30 for 42 of 92** | lakehouse |
| Scrape runs recorded | 582, **`ok=1` on all 582** | `iwcs_ledger_scrapes` |
| Dominant scrape fingerprint | `rows_seen=30, pages=4` on 318 of 582 | `iwcs_ledger_scrapes` |
| Last successful scrape | 2026-07-26 21:55 UTC | lakehouse |
| Emails reconciled | 789 of 20,743 (3.8%); $817,683 outstanding | `sportsbook_emails` |
| Sync liveness | 46 consecutive `SKIP: session not warm` | `~/.local/state/winin-reconcile/reconcile.log` |

---

## 3. Gap register

Severity = impact on proving RPA+OCR, and on the D2 reconciliation that depends on this table.

| ID | Gap | Severity | Status |
|---|---|---|---|
| G-01 | Customer list caps coverage at 90 accounts | **Critical** | **CLOSED** `f2a3c4e` |
| G-02 | Pagination truncates every scrape at ~30 rows / 3 real pages | **Critical** | **CLOSED** `f2a3c4e`, live-proven |
| G-03 | No incremental sync / high-water mark; every tick re-reads the same 30 rows | High | **Half closed** `f2a3c4e` — the scrape now stops early once a page is older than the target by `WININ_LEDGER_DATE_MARGIN_DAYS`, so it is date-bounded instead of unbounded. There is still no PERSISTENT per-account high-water mark, so each tick re-reads the bounded window. Acceptable at this volume; revisit if a single account's window exceeds one page. |
| G-04 | Sync entry point runs the un-fixed search graph; the fix is uncommitted | High | **CLOSED** `38ccd5b` |
| G-05 | OCR column bleed corrupts `value_date` without tripping the trust gate | Medium | **CLOSED** `f2a3c4e` |
| G-06 | 11.4% of rows permanently untrusted, with no re-read policy | Medium | **Policy closed, execution blocked** — `ops/rescrape_untrusted.py` (dry-run by default) is the re-read policy; untrusted share is now 9.87% (371 of 3,759: 194 `unverifiable`, 177 `quarantined_math`). Running it needs a warm session, which needs the tunnel. $8,466.54 of deposits sit behind 3 untrusted mirrors. |
| G-07 | `tx_type` free-text, 8+ spellings of one deposit class | Medium | **CLOSED** `f9e152f` — NOT via a stored `tx_class` column (rejected: a write-time derived value never applies retroactively). Instead the money path and the dashboard were made to agree on every one of the 3,759 rows, pinned by `tests/test_shared_deposit_class.py` and re-derived over the live lake by golden check 12. Found and fixed en route: `down Account`, an OCR transposition of a REVERSAL, was classified as a deposit by the money path. |
| G-08 | No live session: VPN sidecar exited, monitor DEGRADED | High (external) | **RE-OPENED** — the tunnel dropped again 15:03 UTC (sidecar `exited`, monitor `DEGRADED`). Root cause is under the tunnel, not in it: Proton VPN is the host default egress and a flap re-routes an established link, which pppd can only report as dead. Reconnect is one attempt on explicit human go-ahead; not taken. The reconciler is skipping cleanly (`session_not_warm`) every 3 minutes, not erroring. |
| G-09 | Silent failures: `ok` always 1; no acceptance harness | High | **CLOSED** — failed and empty scrapes record `ok=False`, and `ops/replay_verify.py` is the acceptance harness: it re-decides 757 historical reconciliations against the current rules and scores rule COMPLIANCE (not equality with history). Currently **99.74% (755/757)**; the 2 disagreements are genuine late human posts, 35h and 18h after the ATH email. |
| G-10 | Containerised worker has no lakehouse mount, writes fail silently | Medium | **CLOSED** — `docker-compose.yml` binds `/mnt/projects/Deathstar-Lakehouse:/lakehouse` into `winin-worker` and sets `WININ_LAKEHOUSE_CAO=/lakehouse/lance/CAO`. PII stays on a host bind mount, never a network share. |
| G-11 | Warm session races the HDX connect and discards a healthy launch | High | **CLOSED** `f2a3c4e`, live-proven |
| G-12 | The ReAct supervisor prompt is a DOCUMENT, not a running agent | High | **OPEN — needs a decision, not a fix** |

---

## 4. The gaps in detail

### G-01 · The customer list is the coverage ceiling (Critical)

`ledger_sync_cron.customers()` reads Mongo `winin_customers` and caps at `.limit(500)`.
That collection holds **90 documents**. The mirror holds **92 phones**. The two numbers are
the same number: the sync is not slow at reaching the other customers, it is *architecturally
unable* to reach them.

Meanwhile the queue this mirror exists to reconcile lives in the lakehouse:
`sportsbook_emails`, **1,077 distinct phones, 1,072 of them with outstanding deposits worth
$817,683**. Only 87 of those 1,072 have any mirror coverage at all.

This is also a split-brain across stores: the work list is Mongo, the work product is the
lakehouse. It contradicts the direction the rest of the LOB has already moved (`b580975`
migrated reconciliation off Mongo).

**Close it by** sourcing the list from `sportsbook_emails` (distinct phone where
`reconciled == false`), ordered by outstanding value or recency, with the Mongo path kept only
as an override. Removes both the 90-account ceiling and the `docker exec` dependency.

### G-02 · Pagination truncates every scrape at three pages (Critical)

`scrape_pages` advances by clicking page N at `x = 71 + (N-1)*18, y = 680`
(`ledger_scrape_subgraph.py:33-40`). The loop parses a page, clicks the next page number, and
breaks when the parsed transaction ids do not change.

The data says that break fires on the fourth iteration, every time:

- 318 of 582 scrapes report exactly `rows_seen=30, pages=4`
- 42 of 92 customers hold exactly 30 rows
- next most common: `29/4`, `28/4`, `27/4` — same shape, minus rows the parse dropped

Read that as: pages 1, 2, 3 parse at 10 rows each; the click intended for page 4 does not
advance; the guard correctly detects the repeat and stops with `walked=4`. So
`WININ_LEDGER_MAX_PAGES=80` is dead configuration and the true ceiling is **3 pages / 30
transactions per customer**.

The consequence is depth, and depth is binding. Per-customer `value_date` spans in the mirror
run roughly 5 to 12 days; for stake-heavy accounts 30 transactions is a couple of days. The
outstanding email queue reaches back to **2026-01-01**. Even at 100% customer coverage, a
30-row window cannot reconcile a January deposit. Coverage and depth multiply, and today both
are small.

**Close it by** treating the pager as a real affordance instead of a fixed pitch: read the
pager row by OCR, or use the "next" control, and assert page advance by a monotonic
transaction-id boundary rather than inequality alone. Add a per-page row-count assertion so a
short page is a recorded fault, not a silent stop.

### G-03 · No incremental sync (High)

`run_search` deliberately leaves the "Value date from" field alone and takes IWCS's default
recent window (`ledger_scrape_subgraph.py:137-146`) — a sound choice for a 5-minute cron, but
nothing anywhere tracks a per-customer high-water mark. Rows carry `first_seen` / `last_seen`,
yet no read path consumes them to decide *where to resume*. So 582 scrape runs produced 3,312
rows: each tick re-reads the same recent page-set of an already-mirrored customer while 985
customers have never been read once.

**Close it by** splitting two modes on the same graph: **backfill** (widen `date_from` via the
existing calendar-aware `_set_date_range`, walk to exhaustion, run once per new customer) and
**tail** (default window, only for customers with a recent deposit email). Drive selection off
the outstanding queue so effort follows money.

### G-04 · The sync runs the search graph that has the known batch defect (High)

`/ledger/sync` calls `build_search_graph()` before scraping (`http_server.py:3196`). Two
defects in that graph are exactly the batch failure mode:

1. a stale `First name` value ANDs into the JSF query and returns "No records found" for a
   customer who exists;
2. no clean reset from balance-history back to a canonical search page between customers.

Both are fixed in the working tree (`search_subgraph.py`: always write/blank First name; try
the ✕ close-customer affordance `(1894,176)` before the Search nav) and **both are
uncommitted**. Serial drains of 1,000 customers are precisely where they bite, and a
`git checkout` would lose the fix.

**Close it by** committing that change with its test, and confirming the running worker
carries it before any wide drain.

### G-05 · OCR column bleed corrupts dates without tripping the trust gate (Medium)

Customer `7872062807` has `value_date` values of `"07/18/2026 Account"` and
`"Stake 07/21/2026"`: `tx_type` tokens landed in the date band. `verify_running_balance` only
checks the money columns, so a row with a mangled date can still be stored `clean`.

That matters because the ATH ±15 min proximity match is a date/time comparison. A corrupt date
on a clean-labelled row is the one way this mirror can produce a confidently wrong
reconciliation rather than an honest refusal.

**Close it by** adding a per-field shape assertion at parse time (date matches `MM/DD/YYYY`,
`ccy` in a known set, `transaction_id` all digits) and downgrading a row that fails to
`quarantined_parse`. The trust gate should cover shape, not only arithmetic.

### G-06 · 11.4% of rows are permanently untrusted (Medium)

182 `quarantined_math` + 195 `unverifiable` = 377 rows the double-post gate must ignore. The
88.6% clean rate clears B2's ≥85% bar, and failing closed is right. The gap is that nothing
ever revisits them: no re-read, no escalation, no ageing. A quarantined credit is invisible to
reconciliation forever, which shows up downstream as a false "outstanding".

**Close it by** recording quarantine reason codes and re-reading quarantined rows on the next
visit to that customer, promoting when a second independent read agrees.

### G-07 · `tx_type` is unnormalised free text (Medium)

One deposit class arrives as at least eight spellings: `Account`, `Account movil`,
`Account MOVIL DEPOSIT`, `Account MOVIL`, `Account top-up`, `top-up`, `payment`, `movil`.
Classification currently lives downstream in `sportsbook-analytics/analytics.py`, so every
consumer re-implements it and they will drift.

**Close it by** writing a normalised `tx_class` (STAKE / RETURN / DEPOSIT / WITHDRAWAL /
VOUCHER) at store time, keeping the raw string alongside it.

### G-08 · No live session (High, external)

VPN sidecar `cao-agent-platform-winin-vpn-1` exited code 1 at 2026-07-26 22:35 UTC. Monitor
reads `DEGRADED`, `tunnel_up: false`, action `NEEDS_GO_AHEAD`. The reconcile cron has skipped
46 consecutive ticks; the ledger sync is equally dark. Everything else in this document is
work that can be *written* now but only *proven* in a live window, and reconnect is one
attempt on explicit go-ahead.

### G-09 · No acceptance harness; every scrape reports success (High)

`iwcs_ledger_scrapes.ok` is `1` on all 582 rows. `record_scrape` is only reached on the success
path, so a failed scrape writes nothing at all: a customer who never synced and a customer who
synced perfectly are indistinguishable in the run ledger, and there is no denominator for a
success rate.

There is also no test that asserts the thing this capability exists to prove. The pipeline and
reconcile suites are green, but none of them answers "did RPA+OCR read this customer's ledger
correctly".

**Close it by** (a) recording failed scrapes with `ok=0` and a reason, and (b) adding an
acceptance run that asserts the criteria in §5 and fails loudly.

### G-10 · Container writes fail silently (Medium)

The `winin-worker` service has no bind mount for `WININ_LAKEHOUSE_CAO`, so a containerised run
logs an error and continues while the row is lost. The host-nsenter path used today has FS
access, so this is latent, not active. It becomes critical the moment prod moves into the
container.

---

## 5. Acceptance criteria: what "RPA and OCR work together" should mean

The sync is proven when a single run reports, and a harness asserts:

| # | Criterion | Today |
|---|---|---|
| A1 | ≥95% of attempted customers return ≥1 parsed row (search lands, balance history opens) | unmeasurable, `ok` always 1 |
| A2 | Clean rate ≥85% of stored rows | **88.6% ✓** |
| A3 | Depth: pages walked to exhaustion, or an explicit window with a recorded high-water mark | ~3 pages, silent truncation |
| A4 | Coverage: every phone with an outstanding deposit has a mirror entry | 87 of 1,072 |
| A5 | Every parsed page has a screenshot in `winin_process_ledger` | ✓ implemented |
| A6 | Zero silent failures: every attempt writes a scrape record, pass or fail | ✗ |
| A7 | Re-run is idempotent: second run adds 0 new rows for an unchanged customer | ✓ by `merge_insert` |

A2, A5 and A7 already hold. The proof is blocked on A1, A3, A4, A6, all of which are
instrumentation and control-flow gaps rather than perception gaps.

## 6. What is already proven, and should not be re-litigated

- Grid calibration (`balance_history_list_region`) reads the table reliably: B1 `done`.
- The running-balance trust gate works and fails closed; the digit-rescue in `_normalize_money`
  is conservative and backstopped by that arithmetic.
- Evidence capture is real: every results page is persisted as a blob, never deleted.
- Idempotency by `account:transaction_id` holds across 582 runs.
- Single-session discipline holds: `flock -n` shared between ledger sync and reconcile means
  two drivers never touch `:99` at once.
- The targeted `check_deposit_posted` filter path exists and does not depend on pagination,
  which is why C1 is independent of G-02.

## 7. Closure sequence

Ordered so that each step is provable by the next, and so the offline work lands before the
live window opens.

**Offline, now (no session needed):**
1. G-04 commit the search-graph re-entrancy fix with its test.
2. G-01 repoint the customer list at `sportsbook_emails` outstanding phones.
3. G-09 record failed scrapes; add the §5 acceptance harness.
4. G-05 / G-07 parse-shape assertions and `tx_class` at store time.
5. G-03 add backfill vs tail modes with a per-customer high-water mark.

**Live window, on go-ahead (read-only, no money):**
6. G-08 one VPN reconnect attempt, re-warm the session.
7. G-02 calibrate real pagination against a customer known to exceed 30 transactions, and
   confirm page 4+ advances.
8. Run the acceptance harness over a 20-customer sample; publish A1/A2/A3 numbers.
9. Widen to the full outstanding queue in backfill mode.

**Then, and only then:** D0/D2 have a corpus deep enough to reconcile against, and C1's live
validation has a mirror it can trust.

---

## 8. Bearing on the ReAct agent

The ReAct reconciliation agent (`reconcile_agent_prompt_v1.md`, designed, not yet built) reads
this same mirror through `get_synced_credits(phone)` and `read_ledger_rows()`. G-02 and G-01
are therefore upstream of it: an agent reasoning over a 30-row, 8.5%-covered mirror will
correctly and confidently answer `outstanding` for deposits that were in fact credited months
ago. The agent does not need to be built first, and building it first would produce
well-reasoned wrong answers. Fix the substrate, then let the agent reason over it.

---

## 9. Closure run, 2026-07-27 (live, read-only)

VPN reconnect on the first engineered attempt, session warmed, and one sync
iteration driven end to end against live IWCS with `WININ_EXECUTE_ENABLED=false`.
No money leg ran at any point.

### G-02 took three fixes, not one

Each was found by measurement and only exposed the next. The recorded scrape
notes are the audit trail:

| Run | rows | pages | stop reason | what it revealed |
|---|---|---|---|---|
| 1 | 10 | 2 | `no_advance_after_click` | ordinal targeting counted punctuation as links (26 bogus) |
| 2 | 10 | 2 | `no_advance_after_click` | 9 links resolved correctly, click still swallowed |
| 3 | 10 | 2 | `no_advance_after_click` | focus, not geometry: same coordinate worked after `normalize()` |
| 4 | 20 | 2 | `last_page` | advanced once, then the page-2 number shift hid page 3 |
| 5 | **70** | **7** | `last_page` | next-arrow advance; ceiling broken |

The customer had been pinned at exactly 30 rows across every prior scrape. The
mirror now holds 70 rows for them, 69 clean, spanning 07/17 to 07/26.

Worth recording that the first four runs each looked like a plausible success
from the outside. Only the stop reason distinguished them, which is the whole
argument for G-09: without it, run 4's `last_page` at 20 rows would have been
indistinguishable from run 5's `last_page` at 70.

### Evidence written

- `iwcs_ledger`: 3,312 → 3,352 rows; the target customer 32 → 70.
- `iwcs_ledger_scrapes`: 5 records, each carrying `stop=` and `pager_links=`.
- `winin_process_ledger`: 90 rows, **every one with a screenshot artifact** —
  50 search-graph nodes, 40 ledger-scrape nodes, including `scrape_page_1`
  through `scrape_page_7`. Status `ok` on all 90.

### Acceptance criteria, re-measured

| # | Criterion | Before | After |
|---|---|---|---|
| A1 | ≥95% of attempts return ≥1 row | unmeasurable | measurable; 5/5 this run |
| A2 | Clean rate ≥85% | 88.6% | 98.6% on the new rows |
| A3 | Depth walked to exhaustion or recorded | silent 3-page cap | 7 pages, reason recorded |
| A4 | Coverage of outstanding phones | 87 of 1,072 | list now serves all 1,072 |
| A5 | Screenshot per parsed page | ✓ | ✓ (7 of 7) |
| A6 | Every attempt writes a record | ✗ | ✓ pass or fail |
| A7 | Idempotent re-run | ✓ | ✓ (run 2 delta +0) |

A4 is the list being fixed, not the backfill being done: 985 customers have still
never been scraped. That is now a throughput problem rather than a structural
one, which is the point of the change.

### Honest limits

- Run 5 stopped at page 7 with all advance candidates exhausted while the pager
  showed 10 links. Whether pages 8-10 exist for this customer is **unproven**;
  the walk is no longer silent about stopping, but the stop is not yet
  independently verified against a known transaction count.
- One customer is one customer. The self-calibrating advance is designed to
  generalise, but it has been proven on N=1 and needs the batch run to earn that
  claim.
- G-03, G-06, G-07, G-10 and the G-09 harness remain open.


---

## G-12 — the supervisor prompt is not wired to anything

Found 2026-07-27 while closing G-07, by asking the question that catches this whole
failure family: *does anything actually READ this?*

```
$ grep -rl "reconcile_agent_prompt" --include=*.py --include=*.sh --include=*.yml .
docs/IWCS_SYNC_GAP_ANALYSIS_20260727.md      # a mention in prose. That is all.
```

`docs/reconcile_agent_prompt_v2.md` was rewritten from lakehouse evidence — the
deposit-class rule (352 `Return` rows credit money), the trust rule, the corrected
±5 minute clock, the three description shapes (563/130/94), eight page shapes with
frame counts, worked examples from real runs. It is accurate and it is well grounded.
**No code loads it.** There is no ReAct loop in `src/winin_worker/`; the pipeline is
deterministic LangGraph end to end. `vision_agent.py` is the legacy Claude-vision
loop, retained but disabled by the local-OCR-only rule (`WININ_READ_BACKEND=ocr`).

So the prompt currently improves the *specification* of correct behaviour, and the
deterministic pipeline is what enforces it. That is not nothing — the replay harness
scores those same rules at 99.74%. But it is not a supervisor, and it must not be
described as one.

**Why this is a decision and not a task.** The supervisor's purpose is to catch what
the rules do not anticipate. Building it means putting an LLM in the loop beside the
money path, which is an architectural addition with real constraints:

- it must call the local Qwen at `:8000`, never a Claude API (both the winin
  no-vision rule and the no-self-call rule apply);
- it must be strictly advisory at first — able to HOLD a deposit, never to release
  or post one — or it becomes a way around every fail-closed gate now in place;
- it can be validated before it ever sees a live session, by replaying the same 757
  historical reconciliations and measuring where it disagrees with the deterministic
  verdict. Disagreements are the candidate catches; that is the acceptance test.

None of that is blocked. It is simply larger than a gap closure and changes the shape
of the money path, so it is the owner's call to start it.
