# Uber Eats Weekly Reconciliation — Operator Runbook

Pushes one Uber Eats weekly payout into R365 as a Bank Deposit. Production
runtime has two driver modes: `live` (real UEM + real R365 via Playwright)
and `not-implemented` (fail-closed default). No simulated runtime paths.

## The button

Open `/uber-reconciliation.html` (also in the sidebar — "Uber Ledger").
A kanban shows every reconciliation grouped by state:

```
escalated  failed  running  ready  expected  approved
```

**Run All Ready** runs every row in `ready`. The button auto-populates +
auto-promotes the ledger first, so clicking it is sufficient even if no
one has touched the ledger today. Per-row buttons let you Run a single
location, Re-queue an escalated/failed row, or Mark Approved (if you
completed it manually in R365).

**System Check** verifies the production prerequisites (env vars, R365
credentials, UEM storage state, Mongo collections) WITHOUT running any
reconciliation. Use it after any deploy or env-var change.

## Data flow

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

## One-time setup (before live mode works)

### 1. Mongo store mapping
```sh
# Seed Quail Roost (canonical real values from the walkthrough):
npx tsx scripts/seed-uber-store-mapping.ts

# Or seed all 8 CAO locations with PLACEHOLDER UEM IDs (you'll need to
# fix UEM UUIDs for the other 7 before they can be reconciled live):
npx tsx scripts/seed-uber-store-mapping.ts --all
```

### 2. R365 credentials
Already wired into the platform via the DSS reconciliation path. Required
env vars:
```
R365_USERNAME=<your R365 username>
R365_PASSWORD=<your R365 password>
```
The Uber graph reuses `r365Login()` from `dss-workflow.ts` — same login
flow as DSS, same creds, same session.

### 3. UEM storage state (the one-time login)

UEM has no programmatic login (CAPTCHA + 2FA gate the username/password
form). The production-correct approach is Playwright `storageState`:
operator logs in once via the CLI helper, cookies are saved to a file,
graph runs load that file into a fresh browser context.

```sh
# Run on your laptop (interactive — opens a browser window):
npx tsx scripts/login-uem.ts --out ./secrets/uem-storage.json

# A Chromium window opens pointed at merchants.ubereats.com.
# Log in manually (username/password + 2FA + any CAPTCHA).
# When you see the UEM dashboard ("Today's summary"), come back to the
# terminal and press ENTER. Cookies are saved to ./secrets/uem-storage.json.

# Then point the server at the file:
export UBER_UEM_STORAGE_STATE_PATH=$(pwd)/secrets/uem-storage.json
```

For Cloud Run: upload the file to Secret Manager, mount as a file volume
at the path referenced by `UBER_UEM_STORAGE_STATE_PATH`. Alternatively,
inline the JSON via `UBER_UEM_STORAGE_STATE_JSON` (size-limited).

UEM sessions last 30-90 days. When the graph starts failing at
`fetch_uber_payout` with a refusal, regenerate the storage state.

## Env vars (production runtime)

| Var | Required for | Values | Default |
|---|---|---|---|
| `UBER_RECON_R365_DRIVER` | live R365 | `live` / `not-implemented` | `not-implemented` |
| `UBER_RECON_UEM_DRIVER` | live UEM | `live` / `not-implemented` | `not-implemented` |
| `UBER_RECON_DRY_RUN` | safe live validation | `true` to skip all R365 writes | `false` |
| `R365_USERNAME` / `R365_PASSWORD` | R365 live | string | (DSS shares this) |
| `UBER_UEM_STORAGE_STATE_PATH` | UEM live | filesystem path | (unset) |
| `UBER_UEM_STORAGE_STATE_JSON` | UEM live (alt) | inline Playwright storage-state JSON | (unset) |
| `UBER_RECON_CRON_TOKEN` | Cloud Scheduler cron | secret string | (unset — /cron refuses) |
| `RECONCILIATION_VISION_LOGS_BUCKET` | screenshot capture | GCS bucket | (logs to /tmp) |
| `UBER_STRICT_ZERO_EPSILON` | strict-zero ε tuning | float ≥ 0 | `0.005` |
| `UBER_DIFF_SIGN_HISTORY_N` | sign-drift tuning | int > 0 | `4` |
| `UBER_DIFF_SIGN_MIN_MAGNITUDE` | sign-drift tuning | float ≥ 0 | `0.10` |
| `UBER_RECON_MIN_IN_PERIOD_DAYS` | day-count fallback | int > 0 | `7` |

At server boot, a pre-flight check logs a loud warning if `*_DRIVER=live`
is set without the required credentials. Server still boots so the
dashboard + agent surfaces remain available; `POST /run` refuses cleanly.

## Mode progression for production rollout

1. **DRY_RUN** — Set everything live BUT add `UBER_RECON_DRY_RUN=true`.
   The graph navigates real UEM + real R365, reads real data,
   screenshots every step into GCS (when `RECONCILIATION_VISION_LOGS_BUCKET`
   is set) — but `setCheckingAccount`, `setLocation`, `setDate`,
   `tickUndepositedRows`, `addAdjustment`, `approve`, and `unapprove` all
   become no-ops with verbose `[uber-r365-bd-driver] DRY_RUN.*` log lines.
   The graph will (correctly) refuse at `verify_total_pre_approve` because
   the form total stays at $0.00, but you'll have seen every selector
   attempt in the logs and can iterate on prompts until reads work.

2. **Live (full)** — Drop the `DRY_RUN` flag. The graph mutates R365.
   Strict-zero gates and `auto_unapprove` recovery still protect against
   mismatches; `gate_ledger_state` prevents duplicate BDs.

## Ledger states + operator actions

| State | Meaning | Operator action |
|---|---|---|
| `expected` | Ledger row exists; Uber hasn't settled yet | None — wait for Tue |
| `ready` | Settlement date passed; graph can run | Click Run All Ready, or wait for cron |
| `running` | Graph is mid-execution | None — watch the SSE stream |
| `approved` | Done. R365 BD posted and verified | None — terminal |
| `escalated` | Graph escalated (`diff_sign_drift` or similar) | Review the plan; re-queue with a note, or fix upstream and re-queue, or manually complete in R365 and Mark Approved |
| `failed` | Graph failed (driver error, selector mismatch, R365 outage) | Same as escalated; if transient (R365 was down), just re-queue |

## Reason codes

| reasonCode | Meaning | Fix |
|---|---|---|
| `triple_missing` | Store-mapping absent or stale (>90 days) | Re-seed via `POST /api/uber-reconciliation/admin/store-mapping` |
| `already_approved` | Ledger row already in `approved`; duplicate-BD prevention | Operator must Re-queue first to force re-run |
| `concurrent_run` | Another graph invocation in flight for same key | Wait — concurrency lock |
| `bad_pay_period` | Period isn't a Mon→Sun 7-day window | Operator picked wrong dates |
| `uem_breakdown_inconsistent` | Σ(parts) ≠ totalPayout in UEM | UEM schema changed — escalate to engineering |
| `uem_storage_state_*` | UEM storage state missing/expired/malformed | Run `scripts/login-uem.ts` to regenerate |
| `r365_no_undeposited_rows` | R365 has no UberEats rows for this period | Toast import broken for this location |
| `r365_missing_in_period_days` | UEM shows sales for a date R365 has no row for | Toast import gap on specific day(s) |
| `diff_sign_drift` | /Diff sign flipped vs historical pattern | Upstream Uber category mapping changed — review the plan before re-queuing |
| `deposit_total_mismatch_pre_approve` | R365 form Deposit Total ≠ Uber totalPayout after typing | Driver missed a row or R365 rounded weirdly |
| `r365_approve_rejected` | R365 server rejected the Approve click | Read the toast in `lastReason` |
| `post_approve_drift` | R365 silently mutated the row on approve | The 2026-05-07 regression pattern — auto-unapproved; investigate R365 |
| `audit_persist_failed_*` | Mongo write failed | Infra issue; may need manual reconciliation if approved-but-not-audited |

## The math (one canonical example from the 2026-05-14 walkthrough)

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

The /Diff line absorbs Tax-on-NOE-Adj (-$1.72; no chart account) +
sub-cent rounding on Tax-on-Earnings ($0.16). It's accounting completeness,
not a tolerance band. See `pattern_strict_zero_with_diff_residual` memory
and `feedback_zero_tolerance_principle`.

## Source artifacts (Hivemind GCS)

```
gs://hivemind-travis-memory-eu/evidence/cao/walkthroughs/2026-05-14-uber-reconciliation/
  source.mp4              Carlos's silent screen recording (3:20)
  carlos-sop.docx         Carlos's written SOP
  carlos-sop.txt          Plain-text extract
  decisions.md            Step-by-step map from frames to nodes
  frames/                 40 frames at 1/5s
  frames-1fps/            201 frames at 1 fps (dense)
```

LanceDB queryable via:
```sh
~/.claude/hivemind/index-frames.py search "<query>"     # multimodal frame search
~/.claude/hivemind/index-documents.py search "<query>"  # voyage-finance-2 doc search
~/.claude/hivemind/hivemind recall "<query>"            # text memory search
```
