# A dead session was being recorded as a verdict about the money

**2026-07-28, evening.** Asked whether the reconcile was running. It was — every three
minutes, exactly as designed, and that was the problem.

## What the surfaces said

The heartbeat said `ran=true, rc=0`. The summary parsed. The monitor said GREEN.
Every observability surface this system has reported a healthy run at 22:36.

What actually happened at 22:36 is that four deposits were held against an empty
X display by a process that could not see the application at all.

## Decomposition

### 1. The symptom, and what it is NOT

```
search: could not reach the Customer search page (visible screen is None)
        even after clicking the Search nav.
```

This reads like an OCR failure or a navigation failure. It is neither.
`classify_screen` (`search_subgraph.py:192-198`) is title-based:

```python
if "Integrated Wallet" not in joined:
    return None
```

`screen is None` therefore means **the string "Integrated Wallet" appeared in no
window title on :99** — the IWCS application was not on the display. Not
mis-read. Not on the wrong page. Absent.

### 2. The timeline (Citrix's own log, `citrix-ctxcwalogd`)

| wfica pid | started | died | lifetime |
|---|---|---|---|
| 2571780 | 19:54:27 | 22:28:35 | 2h34m |
| 3094474 | 22:30:16 | 22:45:30 | 15m |
| 3143645 | 22:46:52 | — | current |

- `22:30:16` recover launches a client. It renders (late — `recover_session.sh`
  had already given up at its 90s timeout and logged "session did not render").
- `22:35:08` monitor samples: GREEN, `iwcs_window_present=true`. **Correct at that
  instant.**
- Somewhere in the next 57 seconds the window goes.
- `22:36:01` the reconcile cron fires, reads a 53-second-old GREEN, and proceeds.
- `22:36:05 → 22:36:40` four deposits driven, four identical failures, 6s apart.
- `22:36:53` ctxcwalogd shows pid 3094474 cycling sessions — it was coming apart
  while the pipeline worked it.
- `22:40:04` monitor finally flips DEGRADED.

The same signature is in the log at 03:11-03:34 (4-5 per tick, DEGRADED at 03:35)
and at 19:39 (10 items). **The needs_review burst is the leading indicator of a
dead session; the monitor is the lagging one.**

### 3. The defect chain

```
no window
  → classify_screen()          -> None                      search_subgraph.py:192
  → assert_on_search_page()    -> state["error"]            search_subgraph.py:529
  → read_customer()            -> {found: False, reason}    reconcile_reader.py:118
  → route_after_select()       -> "hold_for_review"         deposit_pipeline.py:212
       because `not customer_found` is checked, and nothing else could be
  → hold_for_review()          -> outcome "needs_review"    deposit_pipeline.py:437
       + a DURABLE operator-facing "CUSTOMER NOT RESOLVED for 787…"
  → drain_full_queue()         -> `else: consec_err = 0`    reconcile_run.py:165
```

That last line is the root cause. `stop_after_session_errors=5` — the breaker
named for exactly this scenario, logging *"session likely dead"* — counts only
`outcome == "error"`. A `needs_review` **resets** it. So the breaker could not
fire for the most common session failure there is, and the run exited rc=0 with a
clean summary, and three minutes later it did it again.

The reader had already been taught to carry the reason (2026-07-27, the comment
at `reconcile_reader.py:112` says it in as many words: *"identical whether the
customer does not exist, the session died, or the page never rendered"*). The
router was still throwing that distinction away.

### 4. Why the gate let it through

The cron gates on `monitor/latest.json`, sampled every 5 minutes, and never
re-checks. Three components hold three different definitions of "warm":

| component | test |
|---|---|
| `run_monitor.sh` | window present + logged in, sampled every 5 min |
| `winin_warmkeeper.sh` | `xdotool search --name 'Integrated Wallet'`, not a login page |
| the pipeline | `"Integrated Wallet" in <window titles>`, per item |

None of them re-checks during a run, and the fastest of them samples 100x slower
than a session can die.

## The fix

Five layers, each one testable on its own.

1. **Name it.** `session_present(titles)` — the distinction `classify_screen`
   could not make: app-on-a-strange-screen (navigable) vs no-app (outage).
   `assert_on_search_page` sets `session_unavailable` and stops, rather than
   clicking at fixed coordinates on an empty display.
2. **Carry it.** `read_customer` returns `session_unavailable`, not just prose.
3. **Route it as infrastructure.** `route_after_select` checks it *before*
   `customer_found`, sets `error`, routes to `finalize` → outcome `"error"`.
   **No hold is written**: an outage is not a finding about a deposit.
4. **Break on the first one.** `drain_full_queue` stops immediately on
   `session_unavailable` with `stop_reason="session_unavailable"`. Five-in-a-row
   was never going to fire when a chunk is three items long.
5. **Preflight.** `live_session_ready(page)` — asked ONCE before the live drain.
   No session → skip the drain, **0 deposits touched**, report the mirror phase
   (which needs no UI and is still real work). Every way of having no session
   collapses to one answer, including `page is None`: `XvfbPage` asserts the
   display *in its constructor*, so a dead :99 used to abort the run before the
   mirror phase — losing the half of reconciliation that works fine without a
   display. It now degrades to mirror-only instead of crashing.

Plus two on the ops side:

6. **An honest heartbeat.** `run_reconcile.sh` writes `ran=false` with
   `session_unavailable` for these runs. A run that never saw the application is
   not a run.
7. **A death record.** `winin_warmkeeper.sh` logs, at the moment coldness is
   first observed, whether the client process is still alive — the one bit that
   separates "VDA dropped the session" from "the client died". The client log
   moved out of `/tmp` (systemd-tmpfiles can clear it under a live session, the
   same lesson the locks learned).

## Verification

Baseline before the change, full suite in a detached worktree at HEAD:

```
18 failed, 824 passed, 1 skipped
```

After, same command, same excluded display:

```
18 failed, 837 passed, 1 skipped
```

Identical 18 failures (all pre-existing: `test_access_subgraph`,
`test_http_server`, `test_monitor_*`), +13 = the new tests in
`tests/test_session_unavailable_classification.py`. No regression.

The new tests pin the behaviour, not the implementation:

- an outage is flagged and does **not** flail at the display
- a live session on the wrong screen still self-navigates (the 07-23 ✕ recovery)
- the reader carries the kind, not just the words
- an outage routes to `error` and writes **no** hold
- a genuine unresolvable customer **still** holds, with its reason (regression)
- the drain stops after **one** probe, not four
- ordinary holds still drain to completion (regression)

Live, read-only, against the running session:

```
windows        : ['Integrated Wallet :: Customer details - Google Chrome',
                  'Citrix Workspace', 'PR-ST-IWCS ', 'wfica']
session_present: True
classify_screen: details
```

## The second defect, found by watching the fix work

Within four minutes of the fix landing, a tick came back `needs_review: 1` with a
**live** session. The new code was right to leave it a verdict — `session_present`
was true — but the error was the other variant:

```
search: could not reach the Customer search page (visible screen is 'details')
```

Not `None`. `'details'`. The session was up, on a customer's details page, and the
✕-then-Search-nav recovery could not get back to search.

`winin_process_ledger` stores a screenshot per node, so this one did not need a
hypothesis. The capture from `run-beb85c9626b6` at 23:06 shows the answer:
**`_SEARCH_NAV = (50, 128)` lands on the 'Search' menu and opens its DROPDOWN** —
"Customer search" and "New customer" rendered, and nothing ever clicks the item.
A menu is two clicks; this is one. The page therefore never moves.

Frequency, from the ledger for the four hours to 23:00:

| error | count |
|---|---|
| `assert_on_search_page: screen='details'` | **144** |
| `assert_on_search_page: screen=None` (the outage above) | 72 |
| `assert_on_search_page: screen='results'` | 8 |
| `ledger: WRONG CUSTOMER on details` | 12 |

Twice as many as the outage, mixed into the same undifferentiated `needs_review`
pile — which is exactly why neither was visible until the two were told apart.

The repo already had the right answer and the search graph was not using it.
`page_state.ensure_page(page, "search")` navigates by an **OCR-located, labelled**
affordance — "Back to search page", atlas `(272, 269)`, visible in the capture —
and then *verifies* it landed. `assert_on_search_page` now tries that first and
keeps the blind clicks only as a fallback, so a route that cannot land is a
fallback rather than the primary.

## The third defect: the money gate was refusing on a dropped digit

With the navigation fix live, the next thing the ledger showed was this, twelve
times in an hour:

```
ledger: page_state: WRONG CUSTOMER on 'details' —
        expected account 437915918, screen shows 437915913.
```

The capture from that exact node shows **Account number: 437915918**, twice. So
the guard refused a correctly-loaded customer, and their ledger could not sync at
all, which means their deposits could not reconcile.

Running the production OCR path back over that stored frame reproduces it
deterministically:

```
BANNER BAND  -> 437915913
ACCOUNT DATA -> 437915918      (truth: 437915918)
```

The details page prints the account twice — once in the compressed one-line
banner (y~180), once as a labelled field in the Account data block (y~321).
`observe_page` only ever read the banner, and at that font size tesseract turns
the final 8 into a 3.

Measured over 80 frames from the failing window:

| | count |
|---|---|
| both bands read, **agree** | 10 |
| both bands read, **disagree** | 3 (all `banner=…913` vs `labelled=…918`) |
| banner only | 37 |
| labelled field only | 19 |

Every disagreement is the same misread and the labelled field is right every
time — but neither region is readable on its own often enough to replace the
other. So `observe_page` now reads **both** and the labelled field wins.

This does not loosen the gate. The caller still requires the resolved account to
equal the expected one, so a disagreement can only change *which* read is
compared; it can never turn a mismatch into a match unless the labelled field
itself names the customer we asked for.

## The fourth defect: the fix was in the wrong node, and the counts said so

Re-counting the day's ledger **by distinct failing run** rather than by row
changed the picture. One failure propagates to every downstream node, so row
counts overstate everything by roughly 8-10x — and not uniformly, which reorders
the families:

| family | rows | **distinct runs** |
|---|---|---|
| `normalize_layout: IWCS window not found` | ~920 | **94** |
| `search: name mismatch` (money-safety refusals) | — | 155 |
| `assert: screen=None` (outage) | 72 | **27** |
| `assert: screen='details'` (navigation) | 144 | **22** |
| `search: no customer` | — | 18 |
| `ledger: WRONG CUSTOMER` | — | 10 |

All 94 `normalize_layout` failures carry one reason: **"IWCS window not found"**.
That is the outage — the same condition the classification work above was for.

`normalize_layout` is the **entry node** of the search graph, two nodes upstream
of `assert_on_search_page`. During a real outage it therefore fails *first*, sets
a plain error, and the deposit becomes "CUSTOMER NOT RESOLVED" exactly as before.
The session-absence gate had been put at the node that sees 27 runs while the
node that sees 94 went untaught: **78% of outage-caused holds were bypassing the
fix entirely.**

`normalize_layout` now asks the same `session_present()` oracle. One definition
of "is there a session", asked wherever the answer changes what we do.

With one rule attached, learned from the test that caught it: only a **positive**
read of the window list justifies calling it an outage. No page injected, display
unreadable, anything we could not actually ask — falls through to the existing
mis-sized-window refusal. A mis-sized window is still a real layout refusal and
is never reclassified.

## The fifth defect: a call site that never declared which leg it was

With the outage families accounted for, the largest remaining group was 136 runs
refusing at `verify_match`:

```
search: customer on screen is 'Johnny Alexz' but the email expected None
        — refusing to operate on a mismatched customer.
```

Split by shape: **78 runs where the expected name was `None`**, and 58 real
name-vs-name mismatches (`'Reinaldo Mar'` vs `'marcis flores rivera'` — correct
refusals, money safety working).

The 78 are the defect. `verify_match` decides with:

```python
require_expectation = bool(state.get("require_expectation", True))
```

so a caller that omits the key silently gets the **strict money-path rule**: no
expected name → refuse. The ledger settles which caller, without guessing —
across every `verify_match` row since 12:00 UTC:

| | rows |
|---|---|
| `require_expectation=False` present | 234 error + **113 ok** |
| `require_expectation` **absent** | 82 error + **0 ok** |

Zero successes, ever. That is the signature of a caller that *cannot* pass the
gate, not one that sometimes fails it. Those 82 runs contain only
`search_subgraph` nodes — no scrape, no deposit — so they are standalone lookups.

Three call sites invoke the search graph:

| caller | passes `require_expectation` |
|---|---|
| `reconcile_reader.read_customer` | `False`, with a comment explaining why |
| `deposit_subgraph` pre-post sync | `False`, with a comment explaining why |
| `http_server` `/verify` | **omitted** |

`/verify` is a read-only phone lookup that posts nothing, and it explicitly
allows `expected_name` to be absent. It was simply missed when the other two
were relaxed. Fixed by declaring the leg.

**The regression test is source-level on purpose.** Nothing here is behaviourally
wrong: `verify_match` is right, and so is its strict default. The defect is a call
site failing to declare itself, which no test of the graph's behaviour can catch
and which will recur the next time someone adds a caller. So the test asserts
that every `.invoke({...})` naming `expected_name` also names
`require_expectation`, plus a second test that fails if the set of callers
changes at all.

## What is NOT fixed

**Why the ICA session drops.** Ruled out on this box: no earlyoom or kernel OOM
kill since 18:00, 41 GB available, no `pkill` in the journal at 22:27, tunnel up
and StoreFront reachable throughout, and the destructive `pkill -f "Xvfb :99"`
path (`access_subgraph.py:556,690`) is bypassed by `recover_session.sh`.

Still open: VDA-side idle or disconnect policy, session steal on the shared
`ATHMOVIL` account, or ICA/CGP drops through the FortiGate that a `ppp0`-route
check cannot see. The client writes nothing on the way out — `client.log` ends at
`CreateSurface` — so there is no recorded reason to work from. Fix 7 exists to
produce that evidence at the next drop.

Until then the money path is protected by classification, not by uptime: a
session that dies now costs a skipped tick, not a queue of false refusals.

## Blast radius

No money moved and none could have: the cron leaves `WININ_EXECUTE_ENABLED`
unset (sync-only), and the container executor is separately paused via
`/monitor/executor.paused`. The damage was to the holds table — deposits carrying
"CUSTOMER NOT RESOLVED" for customers nobody looked up, in the exact surface
Carlos asked for on the 07-22 call ("These were just rejected. Why were they
rejected?"). Those items were re-attempted on later ticks and are not lost.
