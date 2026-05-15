# Uber Eats Weekly Reconciliation — Operator Runbook

Pushes one Uber Eats weekly payout into R365 as a Bank Deposit. End-to-end
automated for the simulated path; live path needs a one-time vision-prompt
validation session against real UEM/R365 before flipping the env flag.

## The button

Open `https://<host>/uber-reconciliation.html` (also linked from the
sidebar — "Uber Ledger"). The page shows a kanban of every reconciliation
the system knows about, grouped by state:

```
escalated  failed  running  ready  expected  approved
```

The **Run All Ready** button is the morning-of button. It POSTs to
`/api/uber-reconciliation/ledger/run-ready` which runs every row currently
in `ready` state. SSE streams the per-node progress live in the toast log.

Per-row buttons let you Run just one location, Re-queue an escalated /
failed row, or Mark Approved (if you completed it manually in R365).

## How the data flows

```
cao_store_mapping          → which locations have Uber configured (operator-seeded)
uber_reconciliation_ledger → one row per (location × pay period); MUTABLE state
uber_reconciliation_events → one row per attempt; IMMUTABLE audit log
```

The cron (or operator's "Refresh Ledger" button, or the populate-ledger
admin route) creates ledger rows in `expected` state for each
(mapping × recent pay period). Once a row's settlement date passes, it
moves to `ready`. The graph moves it to `running` on start, then to one
of `approved | escalated | failed`. Operator can re-queue or manually
mark-approved from the dashboard.

## First-time setup (one-time)

```sh
# 1. Seed cao_store_mapping. Quail Roost gets canonical values; the
#    other 7 locations get placeholder UEM IDs you'll fix up later.
npx tsx scripts/seed-uber-store-mapping.ts --all

# 2. Populate the ledger with the last 4 weeks of pay periods.
#    (Or click "Refresh Ledger" on the dashboard.)
curl -X POST http://localhost:3000/api/uber-reconciliation/admin/populate-ledger \
  -H 'Content-Type: application/json' -d '{}'

# 3. Smoke-test against simulated drivers. Should approve Quail Roost
#    with BD072305 and /Diff = -$1.88. Idempotent at the ledger level.
curl -X POST http://localhost:3000/api/uber-reconciliation/admin/smoke
```

## Env vars

| Var | Default | Values | Purpose |
|---|---|---|---|
| `UBER_RECON_UEM_DRIVER` | `not-implemented` | `simulated` / `live` | Which UEM driver to use |
| `UBER_RECON_R365_DRIVER` | `not-implemented` | `simulated` / `live` | Which R365 BD driver to use |
| `UBER_RECON_DRY_RUN` | `false` | `true` | When R365_DRIVER=live, READS live but skips all writes. Use to validate selectors against real R365 before risking a real BD entry. |
| `UBER_RECON_CRON_TOKEN` | (unset) | any string | Required header `X-Cron-Token` on the `/cron` endpoint. Cloud Scheduler sends this. |
| `UBER_STRICT_ZERO_EPSILON` | `0.005` | float ≥ 0 | Half-cent epsilon for the deposit-total strict-zero gates. Don't touch unless you understand why. |
| `UBER_DIFF_SIGN_HISTORY_N` | `4` | int > 0 | How many prior runs `gate_diff_sign_drift` compares against |
| `UBER_DIFF_SIGN_MIN_MAGNITUDE` | `0.10` | float ≥ 0 | Below this magnitude, the sign-drift gate skips (sub-noise) |
| `UBER_RECON_MIN_IN_PERIOD_DAYS` | `7` | int > 0 | Fallback when UEM daily strip is unavailable; how many in-period R365 rows must exist. Set to 0 to disable. |
| `RECONCILIATION_VISION_LOGS_BUCKET` | (unset) | GCS bucket | When set, vision screenshots upload to GCS instead of /tmp |

## Mode progression for production rollout

1. **Simulated** (default). Smoke test works. Dashboard works. No real money moves. Use to verify the operator UX + the agent's explanations make sense.
2. **Live + DRY_RUN**. `UBER_RECON_UEM_DRIVER=live UBER_RECON_R365_DRIVER=live UBER_RECON_DRY_RUN=true`. The driver navigates real UEM + R365, reads real data, screenshots every step into GCS — but doesn't tick any rows, doesn't add any adjustments, doesn't click Approve. Use to validate the vision prompts + Playwright selectors against the real UIs. Logs in Cloud Run will show step-by-step what the live driver attempted. Iterate on selectors here.
3. **Live (full)**. Drop the `DRY_RUN` flag. The graph mutates R365. Strict-zero gates and `auto_unapprove` recovery still protect against mismatches.

## Reading the ledger

The ledger row's `state` field is the source of truth for "where does this work stand". The `lastReasonCode` tells you why it's in that state if non-null. Every state has a meaning:

| State | Meaning | Operator action |
|---|---|---|
| `expected` | Ledger row exists; Uber hasn't settled yet | None — wait for Tue |
| `ready` | Settlement date passed; graph can run | Click Run All Ready, or wait for cron |
| `running` | Graph is mid-execution | None — watch the SSE stream |
| `approved` | Done. R365 BD posted and verified | None — terminal |
| `escalated` | Graph escalated (diff_sign_drift or similar — see lastReasonCode) | Review the plan in the events log; re-queue with a note, OR fix the upstream issue and re-queue, OR manually complete in R365 and mark-approved |
| `failed` | Graph failed (driver error, selector mismatch, R365 outage) | Same as escalated; if it's a transient issue (R365 was down), just re-queue |

## The agent (Bakery → Uber)

In the sidebar. On first message, it fans out `get_uber_ledger` (board view) + `get_uber_location_mapping` and leads with the headline: how many rows need review, how many are ready, what's pending. Decodes structured `reasonCode` values into operator-actionable explanations. Does NOT trigger reconciliations directly — points you to the ledger button.

## Reason codes — when the agent or the dashboard shows you one

| reasonCode | Meaning | Fix |
|---|---|---|
| `triple_missing` | Store-mapping row absent or stale (>90 days) | Re-seed via `POST /api/uber-reconciliation/admin/store-mapping` |
| `bad_pay_period` | Period isn't a Mon→Sun 7-day window | Operator picked wrong dates |
| `uem_breakdown_inconsistent` | Σ(parts) ≠ totalPayout in UEM | UEM schema changed — escalate to engineering |
| `r365_no_undeposited_rows` | R365 has no UberEats rows for this period | Toast import broken for this location |
| `r365_missing_in_period_days` | UEM shows sales for a date R365 has no row for | Toast import gap on specific day(s) |
| `diff_sign_drift` | /Diff sign flipped vs historical pattern | Upstream Uber category mapping changed — review the plan before re-queuing |
| `deposit_total_mismatch_pre_approve` | R365 form's Deposit Total ≠ Uber's totalPayout after typing | Driver missed a row or R365 rounded weirdly |
| `r365_approve_rejected` | R365 server rejected the Approve click | Read the toast in `lastReason` |
| `post_approve_drift` | R365 silently mutated the row on approve | The 2026-05-07 regression — auto-unapproved; investigate R365 |
| `audit_persist_failed_*` | Mongo write failed | Infra issue; may need manual reconciliation if approved-but-not-audited |

## The math (one canonical example)

Pay period 2026-05-04..2026-05-10, Quail Roost:

```
Toast undeposited (7 days × gross-of-tax)         $2,772.56
Adjustments (4 mapped + 1 /Diff):
  70500 - Marketing & Advertising                  -$214.57
  50603 - Delivery /Commission - Third party       -$635.33
  45000 - Refunds                                   -$24.45
  23002 - Uber - Marketplace Facilitator - Taxes   -$177.46
  44500 - Ubereats /Diff (residual)                  -$1.88
                                                  ─────────
Deposit Total                                     $1,718.87  ✓ = Uber's Total Payout
```

The /Diff line absorbs Tax-on-NOE-Adj (-$1.72; no chart account) + sub-cent rounding on Tax-on-Earnings ($0.16). It's accounting completeness, not a tolerance band. See `pattern_strict_zero_with_diff_residual` memory + `feedback_zero_tolerance_principle`.

## Source artifacts (Hivemind GCS)

```
gs://hivemind-travis-memory-eu/evidence/cao/walkthroughs/2026-05-14-uber-reconciliation/
  source.mp4              # Carlos's silent screen recording (3:20)
  carlos-sop.docx         # Carlos's written SOP
  carlos-sop.txt          # Plain-text extract
  decisions.md            # Step-by-step map from frames to nodes
  frames/                 # 40 frames at 1/5s
  frames-1fps/            # 201 frames at 1 fps (dense)
  transcript/             # Whisper output (empty — silent video)
```

LanceDB queryable via:
```sh
~/.claude/hivemind/index-frames.py search "<query>"     # multimodal frame search
~/.claude/hivemind/index-documents.py search "<query>"  # voyage-finance-2 doc search
~/.claude/hivemind/hivemind recall "<query>"            # text memory search
```
