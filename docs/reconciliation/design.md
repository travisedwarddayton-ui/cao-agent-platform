# DSS Reconciliation — design notes

This document captures the design decisions, the bugs that drove them, and the
accounting framing behind the production R365 DSS approval automation. It is
intended as the durable engineering record so future changes don't drift away
from why the pipeline is shaped the way it is.

Code lives in:
- `src/reconciliation/approval-gates.ts` — the gate
- `src/reconciliation/approve-via-vision.ts` — preview / commit orchestration
- `src/reconciliation/dss-workflow.ts` — Playwright primitives, R365 API, deposit write
- `src/reconciliation/vision-approve-agent.ts` — vision agent
- `src/reconciliation/preview_store.ts` — Mongo bundle persistence

---

## What this automates

A bookkeeper used to do this by hand, every day, for 15 locations:

1. Open R365 → Daily Sales Summary list → pick an "In Progress" row.
2. Look at the Totals tab. Note the negative `Over/Short`.
3. Open the Journal Entry tab. Find the `Deposit 1 Amount - <location>` line; note the debit amount.
4. Switch to Toast → Reports → Cash Drawer History. Read the **Expected Deposit** field.
5. Confirm the two values agree.
6. Switch back to R365 → Deposit tab → type the value into the Deposit #1 field.
7. Hit Save / Approve. Confirm the row flips to "Approved" with `Over/Short = $0`.
8. Repeat for the next row.

The pipeline does the same set of operations programmatically, with explicit
gates between each step.

---

## Pipeline architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│  PREVIEW MODE                                                        │
│   1. Login                                                           │
│   2. Stable grid scrape (locate row + status + deposit)              │
│   3. Stable form-URL scrape                                          │
│   4. Journal D=C check (one-shot XHR; no stability)                  │
│   5. Form-state probe (transactionId, validation, NetSales)          │
│   6. Toast aggregation (orders + cash entries)                       │
│   7. Coherence: Σ(payment.amount + tips) === Σ(check.totalAmount)    │
│      — strict zero, no tolerance                                     │
│   8. Vision agent in dry-run (locates Approve button only)           │
│   9. Persist AccountingDiagnostics snapshot to Mongo (PreviewBundle) │
│  → return previewId                                                  │
└──────────────────────────────────────────────────────────────────────┘

       (operator reviews preview UI, decides to commit)

┌──────────────────────────────────────────────────────────────────────┐
│  COMMIT MODE                                                         │
│   1. Atomically consume the preview bundle (race-safe)               │
│   2. Re-run the gate FRESH (steps 1–7 above)                         │
│   3. diffAccounting(preview.snapshot, fresh) — refuse on ANY drift   │
│   4. ★ NEW: writeDepositInPlace(formUrl, fullDayDeposit)             │
│      — PUT Deposit1 + dm_TotalDeposit + dm_totaldeposit_Base         │
│      — verify via PUT echo + independent GET                         │
│      — refuse with deposit_write_failed on any mismatch              │
│   5. Vision agent LIVE (real clicks, sees green badge)               │
│   6. Grid verify: re-fetch DSS grid up to 3 times;                   │
│      only count saved if approvalStatus === 'Approved'               │
│   7. Audit event written before AND after Playwright run             │
└──────────────────────────────────────────────────────────────────────┘
```

The two-pass integrity contract (preview snapshot → commit fresh + diff) is the
core invariant. If anything drifted between preview and commit (operator edited
in another tab, sync re-ran, R365 recomputed, …), the commit refuses and forces
a fresh preview.

---

## Why each layer exists

### Stability retry (grid + form URL scrape)

R365's `GridSourceRequest` is non-deterministic. The same query can return 0
rows, 17 rows, or anything in between across runs in the same session. Pattern:
read N times; accept on two consecutive matching readings. Without this, the
gate flips between "no row found" and "row present with status X" depending on
luck.

### Journal D=C check via one-shot XHR (NOT stability retry)

`GetTransactionDetails` only fires once per page navigation. Stability retry
would never get a second matching read because there is no second read. Pattern:
first-success-wins; up to 4 attempts on incomplete reads only; one balanced
read is trustworthy because R365's accounting engine computes D/C
deterministically.

### Strict-zero coherence

Tested briefly with `max($10, 0.25%)` industry tolerance during 2026-05-06.
User explicitly directed: "There has to be exact match." Tolerance lets real
anomalies through silently — refusal is correct accounting posture. Books
either close or they don't.

### Two-pass integrity contract

Preview captures `AccountingDiagnostics` in Mongo with TTL. Commit re-runs the
gate, runs `diffAccounting`, refuses unless every field matches preview to the
cent. This is the equivalent of two-phase commit at the accounting layer:
preview is the prepare, commit is the commit, drift is the abort.

### Deposit write (added 2026-05-08 after bookkeeper feedback)

See "The bookkeeper bug" below. R365's `Deposit1` field is operator-entered;
without our PUT, R365 records `Deposit1 = $0` and locks in `Over/Short =
−<expected_cash>` at approval. The write lands BEFORE the vision agent
clicks Approve so R365 recomputes `Over/Short = $0`.

### Vision agent (NOT API-direct SaveTransaction)

API-direct SaveTransaction broke 3 stores on 2026-04-22 (Bird Road, Hollywood,
Quail Roost) by creating orphaned journals. Recovery required deleting the
DSS row and waiting for R365's Connect Tool to repoll from POS (~30 min).
Vision agent uses real `page.mouse.click(x, y)` events that mirror operator
behavior and produce the correct `qe("Approve")` chain (which fires
SaveTransaction internally with the right preconditions).

### Grid verify

Vision agent's `done(status='approved')` is treated as a CLAIM, not truth. At
least one Islamorada attempt (4/17) reported `approved` while R365's grid
still showed `Unapproved` — false-positive on the visual confirmation. The
single source of truth is R365 itself; we re-pull the grid up to 3 times after
the click and only count `saved` if `approvalStatus === 'Approved'`.

---

## The bugs we have already paid for

### 2026-04-22: API-direct SaveTransaction broke 3 stores

Symptoms: Bird Road, Hollywood, Quail Roost all left in broken-form state
(`validationMessage` set, `transactionId = null`). Cause: calling
`/ServiceStack/SaveTransaction` directly with the wrong preconditions
created orphaned journals R365 couldn't reconcile.

Fix: switched to vision-driven UI clicks. Added the G1/G2/G3 guards to
`saveDSSDeposits`. Added the form-state-probe gate criterion (`broken_form`
reason code).

### 2026-05-06: Toast date off-by-one

Symptoms: residual variance of $5–$709 across stores in coherence checks.
Cause: `new Date('2026-04-29')` parses as UTC midnight, which is 8 PM ET
the prior day. `dateToBusinessDate` correctly extracts ET parts but on
input that's already shifted, returning `20260428` for input string
`2026-04-29`. The reconciliation was comparing R365 day N against Toast
day N-1.

Fix: new `isoToBusinessDate(iso: string): number` helper that bypasses
`new Date(string)` entirely. Variance dropped to $0 on multiple stores;
~23%-of-net pattern at Islamorada disappeared.

### 2026-05-07: Playwright route-handler race

Symptoms: bulk preview→commit on multiple Islamorada dates crashed
mid-row 4/20 with `route.continue: Route is already handled!` at
`dss-workflow.ts:759`. Cause: when the same Page runs many grid scrapes
back-to-back, in-flight requests can fire AFTER `unroute` with stale
Route objects, double-invoking the handler. The catch block called
`route.continue()` unconditionally, which throws if the route was
already fulfilled.

Fix: defensive route handlers — wrap both the success-path `route.fulfill`
and the catch-path `route.continue` in their own try/catch with
`/* already handled */` comments. The captured response body is what we
actually need; tolerate already-handled routes.

### 2026-05-08: Deposit1 not written before approval (the bookkeeper bug)

Symptoms: 5 of 6 Islamorada rows the bulk approved closed with
`Over/Short = -$XXX` because `Deposit1` was left blank. Bookkeeper
emailed: "the rest of the days tie to net sales but the deposit portion
was left blank showing as a shortage of funds in the system."

Cause and the deeper lesson: see "Why coherence didn't catch it" below.

Fix: extracted `writeDepositInPlace` from `saveDSSDeposits`'s inner
loop, wired it into `approveViaVision`'s commit path between snapshot
diff and vision agent. New `deposit_write_failed` reason code.

---

## Why coherence didn't catch the deposit bug

A daily DSS row is **two** journal entries, not one:

**Journal A — Sales close (R365 auto-generates from Toast feed):**
```
Dr  Undeposited Funds   $507    ← cash collected, not yet at bank
Dr  AR / Credit Cards   $1,671  ← non-cash tenders
    Cr  Sales                  $2,036
    Cr  Sales Tax              $142
                          D = C ✓
```

**Journal B — Operator records the deposit:**
```
Dr  Bank Account        $507
    Cr  Undeposited Funds      $507
                          D = C ✓
```

End-of-day trial balance demands `Undeposited Funds = $0`. It's a clearing
account; every day's collected cash should pass through and zero out. Any
debit balance left in `Undeposited Funds` overnight is a real imbalance on
the balance sheet.

The original "coherence" gate verified Journal A's D=C, Toast self-coherence,
and net-sales cross-system match — three intra-layer consistency checks. None
of them verified that Journal B existed or was correct. A passing row could
ship with `Undeposited Funds = $507` left dangling.

The signal `dm_OverShort != 0` *is* the imbalance — it's literally
`actual_deposit - expected_deposit`. R365 already computes it. Both `r365Deposit`
and `fullDayDeposit` were already in `AccountingDiagnostics`. The comparison
between them was never wired.

**The lesson:** an imbalanced journal would show `Dr=$10, Cr=$8` — R365 flags
it. A missing journal is silent — there's nothing to flag because nothing
exists. "Coherence" via journal D=C catches the first; cross-layer
reconciliation catches the second. Naming the bundle "coherence" implied
trial-balance close it didn't deliver.

**The right financial-equation test** (added 2026-05-08, paired with the
deposit write):

```
toastFullDayDeposit  ===  r365Deposit       (i.e. dm_OverShort === 0)
```

That single equality is the trial-balance close for the day at the
cash-clearing-account level.

---

## Failure modes the gate refuses on

| Reason code | Trigger | Recovery |
|-|-|-|
| `unmapped_location` | Location not in Toast `RESTAURANTS` GUID map | Add to map or fix typo |
| `no_dss_row` | R365 grid scraper never stabilised, or row genuinely absent | Retry; if row missing, R365 hasn't synced yet |
| `journal_unbalanced` | R365 GL journal has `D ≠ C` after 4 attempts | Delete row in R365, wait for Connect Tool repoll (~30 min) |
| `broken_form` | `transactionId == null` or `validationMessage` set | Same as journal_unbalanced — orphaned journal |
| `coherence_variance` | `Σ(payment.amount + tips) ≠ Σ(check.totalAmount)` (strict zero) | Real Toast anomaly: open tabs, dispute timing, cash tip-outs. Investigate at store level |
| `no_toast_data` | Toast API error | Retry; check token / network |
| `deposit_write_failed` | PUT to Deposit1 didn't echo expected value | Form may be locked; check R365 for concurrent operator edit |

The gate is intentionally strict. Refusal means an operator must investigate.
This is the right posture — books that don't tie should not be auto-approved.

---

## Operational scripts

In `scripts/`:

| Script | Purpose |
|-|-|
| `scan-r365-status.ts` | Wide grid scrape, no date filter — current Approval Status across all locations |
| `toast-coherence-check.ts` | Toast self-coherence per location for a date — finds strict-zero passing rows |
| `islamorada-full-gate.ts` | Full gate (Toast + R365 form + journal) per date — pass/refuse with reasons |
| `islamorada-prod-preview.ts` | Production preview — captures bundle in Mongo |
| `islamorada-prod-commit.ts` | Production commit by previewId — runs vision agent |
| `islamorada-prod-bulk.ts` | Sequential preview→commit per date for a list of dates |
| `proof-deposit-write.ts` | Standalone deposit-write proof: target row → write Deposit1 → before/after diff |
| `demo-deposit-fix.ts` | End-to-end demo: preview→commit on one row, captures R365 form before/after |
| `inspect-preview.ts` | Inspect a Mongo PreviewBundle by previewId |
| `smoke-mongo-preview.ts` | Smoke-test the preview store integrity |
| `smoke-stream-chat.ts` | Smoke-test the streaming chat agent loop (separate from reconciliation) |

---

## Future work

- **Cross-layer assertion in the gate**: add `r365Deposit === fullDayDeposit`
  as a fourth gate criterion (`deposit_unrecorded` reason code). Currently
  the deposit write does an internal verify, but the gate doesn't assert at
  the contract level. Defense in depth.

- **Concurrent bulk**: pipeline is currently serial (~230s/row). Per-row
  fresh browser context → can parallelize 4-8 ways without state leak.
  Per user direction this is on hold ("do this in serial not parallel").

- **Persistent browser across bulk**: each preview and commit launches a
  fresh browser and re-logs in (~24s/row of pure login overhead). Reuse
  one logged-in session across all rows in a bulk → save ~20-25s per row.
  Risk: state leak between rows; needs careful session reset between calls.

- **Anthropic prompt caching for vision agent**: runs currently show
  `cacheReadTokens: 0`. System prompt + previous-turn screenshots could be
  cached. ~50% token savings + faster TTFT.

- **Islamorada chronic backlog**: not a code problem. Store-level cash
  handling needs operator attention. Don't loosen the gate.
