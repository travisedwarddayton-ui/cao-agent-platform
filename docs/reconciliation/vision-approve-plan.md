# DSS Reconciliation — Vision-Driven Approval Commit

**Status:** Phase A built — awaiting first dry-run
**Owner:** Travis Dayton
**Author:** AI assistant (Claude Opus 4.7)
**Last updated:** 2026-05-04 (post-build)

> **Update 2026-05-04 (post-build):** Phase A is implemented. Commit-gating is enforced at the API layer (every commit MUST reference an unconsumed, unexpired previewId — the server rejects commit calls without one). Canary location locked to **Galloway** via `RECONCILIATION_VISION_CANARY_LOCATIONS`. Audit trail confirmed empty for vision-approve attempts (no E2E precedent yet — Phase A is therefore load-bearing; the dry-run is the first time anyone sees what the agent's reasoning looks like on real R365 screenshots).
>

---

## 1. Context

The Daily Sales Summary (DSS) reconciliation workflow has three logical phases:

1. **Read** — pull R365 + Toast for the date, build the comparison.
2. **Save Deposit** — PUT the deposit value into R365 via API (`saveDSSDeposits`).
3. **Approve / commit** — flip the row to `Approved` so the journal posts.

Phases 1 and 2 are automated and reliable. **Phase 3 is manual today** — the operator clicks "Approve" in R365's UI for each of ~18 locations every day. This document plans the automation of Phase 3.

### Why this is the third attempt at automating Phase 3

Two prior attempts are documented in code comments (`src/reconciliation/dss-workflow.ts`):

| Attempt | Approach | Failure mode | Status |
|---|---|---|---|
| #1 | Vision agent clicks the Approve dropdown | Agent called `done()` after clicking the dropdown trigger but before clicking the menu item. Audit log lied: said `saved` while R365 still showed `Unapproved`. | Abandoned (line 732 comment) |
| #2 | API-direct `SaveTransaction` with `action="Approve"` | Broke 3 stores on 2026-04-22 (Bird Road, Hollywood, Quail Roost). R365 nulled `transactionId` on inconsistent input; rows required manual deletion + 30-min Connect Tool repoll. | Function `approveDSSEntries` exists at line 1930 but is **deliberately not called** by the server route (line 894 explains why). |

The current production path (`saveDSSDeposits` only) sets the deposit but stops short of approval — leaving the manual click as the gap.

### Why vision is the right approach this time

The core lesson from attempt #1: **the vision agent's `done()` cannot be trusted as ground truth.** Independent verification was missing. We now have it:

- `fetchDSSStatusMap(page, date)` (already in the codebase, line 738) re-pulls R365's grid and reads `ApprovalStatus` directly per row. It's an out-of-band check that doesn't trust anything the agent says.
- `audit_store.ts` already has chain-of-custody (`pending → saved/failed`).

The combination — vision drives the click, grid verification confirms it landed, audit log records the truth — closes the gap that killed attempt #1.

API-direct (attempt #2) cannot be revisited safely without R365 vendor support. The `SaveTransaction` endpoint and the UI's Approve action write different state, and the divergence is empirical and undocumented. Vision-driven UI clicking is the only known path that produces the same state R365's UI does.

---

## 2. Goals

### In-scope
- Automate the Approve click for clean DSS rows (status `clean`, journal balanced, deposit saved).
- Independent grid-verification that the click actually landed.
- Audit trail that cannot lie (mandatory grid-check before marking `saved`).
- Per-location screenshot retention for forensic review.
- Dry-run mode (`RECONCILIATION_VISION_DRY_RUN=1`) and canary mode (single location).

### Out-of-scope (this WP)
- Auto-recovery of "broken" R365 rows (the "delete + wait for repoll" path). Stays manual.
- Vision-driven deposit entry. `saveDSSDeposits` API path stays.
- Vision-driven login. Login uses Playwright + form fill (works fine).
- Multi-tenant: this is for CAO Bakery's R365 instance only. Generalisation is a future WP.

---

## 3. Non-goals (explicit)

- Not replacing the API-direct deposit save with vision.
- Not rebuilding the Python vision worker — port the relevant ~120 LOC of agent-loop logic into TypeScript.
- Not introducing a new Anthropic SDK dependency — use the existing `@anthropic-ai/sdk` already imported by `dss-workflow.ts`.

---

## 4. Architecture

```
                ┌──────────────────────────────────────────┐
                │      POST /api/reconciliation/           │
                │           workflow/approve               │
                └──────────────────────────────────────────┘
                                 │
                                 ▼
       ┌───────────────────────────────────────────────────┐
       │ recordApprovalAttempt() — pre-write audit pending │
       └───────────────────────────────────────────────────┘
                                 │
                                 ▼
       ┌───────────────────────────────────────────────────┐
       │ saveDSSDeposits(date, depositAmounts)             │
       │  ─ for each location, API-direct PUT              │
       │  ─ unchanged from today                           │
       └───────────────────────────────────────────────────┘
                                 │
                                 ▼
       ┌───────────────────────────────────────────────────┐
       │ approveViaVision(date, locations)  ◀── NEW        │
       │  ─ for each location whose deposit save succeeded │
       │  ─ navigate to DSS form URL                       │
       │  ─ run vision-agent loop (max 8 steps):           │
       │       screenshot → click(x,y) | wait | done()     │
       │  ─ on done(), call fetchDSSStatusMap and confirm  │
       │  ─ persist screenshots to GCS or /tmp             │
       └───────────────────────────────────────────────────┘
                                 │
                                 ▼
       ┌───────────────────────────────────────────────────┐
       │ completeApprovalAttempt(eventId, status, reason)  │
       │  ─ status='saved' only if grid says Approved      │
       │  ─ status='failed' otherwise (with grid evidence) │
       └───────────────────────────────────────────────────┘
```

### Component responsibilities

| Component | Responsibility |
|---|---|
| `vision-approve-agent.ts` (new) | Pure vision-loop module. Takes a `Page` + goal, returns `{ result, steps, screenshots[] }`. No knowledge of DSS. |
| `approveViaVision()` in `dss-workflow.ts` (new) | Domain glue. Iterates locations, calls the agent, runs grid verification, returns saved/failed. |
| `fetchDSSStatusMap()` (existing) | Independent verification. Used both as the post-action gate and on workflow read. |
| `audit_store.ts` (existing) | Chain-of-custody logging. No changes needed. |
| Server route (existing) | Wire the new flow behind a feature flag for canary. |

### Strict invariants

1. The vision agent's `done(status='approved')` is **never** trusted as ground truth. The audit log only marks `saved` when `fetchDSSStatusMap` confirms `ApprovalStatus === 'Approved'`.
2. The agent's tools are limited to `click(x,y)`, `wait_ms(ms)`, `done({status, reason?})`. No `type_text`, no `press_key`, no navigation tools — they aren't needed for Approve and limit blast radius.
3. Step cap: 8. Beyond that, the agent has clearly lost the thread. Bail with `failed`.
4. Dry-run mode: every tool call (especially `click`) becomes a no-op log entry. Screenshots and reasoning still captured. Used to validate the agent before letting it touch R365.
5. One concurrent vision approval at a time per Cloud Run instance — Anthropic's vision API is rate-limited and the screenshot loop is memory-heavy.

---

## 5. Files affected

### New
| Path | Purpose | LOC est. |
|---|---|---|
| `src/reconciliation/vision-approve-agent.ts` | Pure agent loop (port of the Python worker, narrowed to approve tools). | ~150 |
| `src/reconciliation/vision-approve-agent.test.ts` | Unit tests using fixture screenshots. | ~100 |
| `docs/reconciliation/vision-approve-plan.md` | This document. | (this file) |

### Modified
| Path | Change |
|---|---|
| `src/reconciliation/dss-workflow.ts` | Add `approveViaVision()` function (~150 LOC). No changes to existing exports. |
| `src/server.ts` | `/api/reconciliation/workflow/approve` route: after `saveDSSDeposits`, optionally call `approveViaVision` based on `RECONCILIATION_VISION_APPROVE` flag. Audit log integration unchanged. |
| `.env.example` | Add `RECONCILIATION_VISION_APPROVE`, `RECONCILIATION_VISION_DRY_RUN`, `RECONCILIATION_VISION_CANARY_LOCATIONS`, `RECONCILIATION_VISION_LOGS_BUCKET`. |

### Untouched (for reviewer's confidence)
- `audit_store.ts` — chain-of-custody is already correct.
- `approveDSSEntries()` (the broken API-direct path) stays in the file as historical reference but remains uncalled.
- `saveDSSDeposits()` — Phase 1 unchanged.
- `vision_agent.py` (winin-citrix worker) — kept as the reference implementation. Not imported.

---

## 6. Phased delivery

### Phase A — Infrastructure & dry-run (Day 1)
1. Create `vision-approve-agent.ts` with the agent loop, `click` / `wait_ms` / `done` tools, and a strict system prompt (text in §7). Tools are wired against the `Page` object.
2. Create `approveViaVision()` glue in `dss-workflow.ts`.
3. Wire feature flags in the server route.
4. Stand up the GCS bucket (or `/tmp/` fallback) for screenshot logs.
5. **Set `RECONCILIATION_VISION_DRY_RUN=1` in env** — no real clicks happen.
6. Run against yesterday's reconciliation; manually review screenshot logs and agent reasoning for 18 locations.

**Phase A success criteria:** for ≥ 17 of 18 locations, the dry-run logs show the agent correctly identified the dropdown trigger and the menu item without clicking. For any failures, the screenshots are diagnostic enough to fix the prompt or add a deterministic guard.

### Phase B — Canary on one location (Day 2–4)
1. Set `RECONCILIATION_VISION_DRY_RUN=0` and `RECONCILIATION_VISION_CANARY_LOCATIONS=Tampa` (or whichever location is least sensitive — pick by daily volume).
2. Other locations: deposit-save runs, then approve falls through to manual.
3. Run for 3 consecutive business days.

**Phase B success criteria:** Tampa goes from `clean` → `Approved` via vision on all 3 days, with grid-verified audit log entries. Zero rows broken. Screenshot logs reviewed daily.

### Phase C — Ramp (Day 5–7)
- Day 5: 4 locations.
- Day 6: 9 locations.
- Day 7: all 18.

Each ramp step requires zero failures from the prior step.

### Phase D — Cleanup (Day 8+)
- Remove `RECONCILIATION_VISION_DRY_RUN` env var (no longer needed).
- Remove `RECONCILIATION_VISION_CANARY_LOCATIONS` (now implicitly all).
- Move feature flag default to `true`. Keep the flag for emergency disable.

---

## 7. The system prompt

This is the single most important code change. The earlier vision attempt failed because of an underspecified prompt. Draft below — open for review/edits before code.

```
You are a control agent for the R365 Daily Sales Summary "Approve" UI.

OBJECTIVE: Click the Approve menu, then click the "Approve" menu item, then
verify the page status updates to show "Approved" before calling done().

CRITICAL RULES — read every one before acting:

1. The Approve button is a DROPDOWN. The first click OPENS the dropdown
   and reveals the menu items. The SECOND click on the "Approve" menu
   item is what actually approves. Do NOT call done() after the first
   click — that is the dropdown trigger, not the action.

2. Before calling done(status="approved"), you must visually confirm the
   page now shows the row as "Approved". This usually appears as a green
   badge, a status text change, or the Approve button disappearing.
   If you have not seen this confirmation, take another screenshot and
   wait — do not assume.

3. If the page already shows "Approved" or you cannot find an Approve
   menu in the UI, call done(status="already_approved").

4. If you cannot find the Approve menu after 2 screenshots, or the UI
   shows an error/broken state, call done(status="failed", reason="<one
   sentence describing what you see>").

5. You have 8 steps maximum. After step 6, prefer calling done() with
   your best assessment over taking more screenshots.

6. Tool reference:
   - click(x, y): clicks at viewport coordinates. Coordinates are 0-based
     from the top-left.
   - wait_ms(ms): pauses for UI updates. Maximum 2000ms per call.
   - done({status, reason?}): finishes. status is "approved" |
     "already_approved" | "failed".
```

Subject to refinement after Phase A dry-run reveals where the agent actually goes wrong.

---

## 8. Open decisions for the reviewer

1. **Screenshot persistence.** GCS (`gs://cao-reconciliation-vision-logs/`, 30-day TTL, ~$0.50/month) vs `/tmp/` (free, lost on Cloud Run restart). I recommend GCS. **Reviewer to confirm bucket name + TTL.**
2. **Canary location.** Which of the 18 is least sensitive to a 1-day breakage in the unlikely event vision goes wrong? Suggest Tampa (highest volume, but well-staffed); reviewer's call.
3. **Step cap.** 8 max — too generous, too tight, or right? Each step ≈ 5–10s of latency + ~$0.005 cost. 8 steps = 40–80s wall, ~$0.04 per location.
4. **Concurrency.** Run the 18 locations sequentially (~15 minutes wall, simple, easy to debug) or in parallel pools of 4 (~5 minutes, 4× the Anthropic rate-limit pressure)? Recommend sequential for canary, evaluate parallel post-Phase D.
5. **Failure mode UX.** When approval fails for a location, current behaviour is to surface the row as `failed` in the audit. Should the workflow ALSO open the R365 form URL for that location in an email-actionable form so the operator can finish the click? (Slight scope creep but a real UX improvement.)
6. **Phase H trigger.** Per the project's TOGAF governance, this WP introduces a new dependency category (vision API). Does this need an ADR (architecture decision record)? Recommend yes — short, documents the verification-gate invariant.

---

## 9. Risks

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R-1 | Vision agent clicks wrong UI element, approves wrong row or wrong action | Low | High (could break a row) | Mandatory grid-verification gate. Agent's `done()` is never trusted. Dry-run mode validates before any click. |
| R-2 | R365 UI changes (Angular template update) break the agent's mental model | Medium (over a year) | Medium | Vision is more robust to layout changes than selectors. Screenshots in audit log give early signal. Prompt update is the fix path, not selector chasing. |
| R-3 | Anthropic vision API outage during reconciliation window | Low | Low | Falls through to manual — same as today. Audit log records `failed` with reason "vision API unreachable". |
| R-4 | Anthropic cost spikes (e.g., agent uses 50 steps instead of 5 due to UI confusion) | Low | Low | Hard step cap of 8. Daily cost ceiling: 18 locations × 8 steps × $0.005 = $0.72/day worst case. |
| R-5 | Audit log + grid disagree (e.g., R365 cache lag): grid says `Unapproved` but the row is approved in the backend | Low | Medium | After agent's `done()`, wait 2s before grid fetch. If grid still shows `Unapproved` after 2 retries with 5s spacing, mark `failed`. The status really hasn't propagated and the run was a no-op. |
| R-6 | Screenshot leak in logs (deposit amounts, customer info) | Medium | Medium | DSS form does not contain PII. Deposit dollar amounts ARE in screenshots — ensure GCS bucket has IAM restricted to Travis + a reviewer SA. No public access. |
| R-7 | Concurrent runs (e.g., manual operator click during automated run) | Medium | Medium | Audit log already records the operator who initiated. Add a guard: if the row's `ApprovalStatus` is `Approved` BEFORE the agent runs, skip with `already_approved`. |
| R-8 | Vision misidentifies "Approved" status visual indicator (R365 has multiple status badges in proximity) | Medium | Medium | The prompt explicitly requires the agent to look for the change. The grid-verification gate catches mistakes regardless. |

---

## 10. Test & evaluation plan

### Unit tests (Phase A)
- `vision-approve-agent.test.ts` — mock the Anthropic client, fixture screenshots covering: (a) Approve menu present, (b) already-approved state, (c) broken row, (d) ambiguous UI. Assert correct tool sequence + final `done()` payload.
- Step-cap test — agent that loops forever should hit 8 and fail cleanly.

### Integration tests (Phase A → B)
- Dry-run on 18 locations with yesterday's data. Manual review of screenshots + reasoning for ≥ 17/18 correct.
- Live canary on Tampa for 3 consecutive business days. Compare audit-log outcome to grid status — must be 100% concordant.

### Continuous evaluation (Phase C+)
- Daily: a small worker that pulls the prior day's audit events + screenshot logs, computes (a) % vision success rate, (b) % grid-verification disagreement, (c) average step count. Alerts if any drift.
- Monthly: re-baseline the prompt against any UI changes R365 has shipped (visible in screenshot-diff between months).

---

## 11. Operational runbook

### "Reconciliation broke this morning" — first 5 minutes

1. Check `dss_approval_events` collection for today's date. Are there pending events that never completed? If so, agent crashed mid-run.
2. Check `audit_store` reasons for `failed` events. Common signals:
   - `"vision agent reported success but R365 grid disagrees"` — grid-verification caught a lie. Agent prompt may need update.
   - `"vision API unreachable"` — Anthropic outage. Wait + retry.
   - `"step cap reached"` — UI changed or agent confused. Pull screenshots from GCS.
3. Set `RECONCILIATION_VISION_APPROVE=false` to disable; revert to manual click for the day. Operator finishes by clicking in R365's UI.
4. After resolution, re-enable the flag.

### Disable in one command
```
gcloud run services update cao-agents \
  --region=us-central1 \
  --project=spring-iris-316216 \
  --update-env-vars=RECONCILIATION_VISION_APPROVE=false
```

### Re-enable in one command
```
gcloud run services update cao-agents \
  --region=us-central1 \
  --project=spring-iris-316216 \
  --update-env-vars=RECONCILIATION_VISION_APPROVE=true
```

---

## 12. Rollback

1. **Per-day rollback (no code change):** set `RECONCILIATION_VISION_APPROVE=false`. Reverts to today's behaviour: deposit-save runs, operator clicks Approve manually.
2. **Per-revision rollback (code change):** revert the commit that added `approveViaVision`. The function is opt-in via flag; default-off means existing behaviour is preserved without revert.
3. **Catastrophic — vision broke rows in R365:** the same recovery as the 2026-04-22 incident — manual deletion of broken rows in R365's DSS list, wait 30 min for Connect Tool repoll, re-run reconciliation.

The grid-verification gate makes #3 effectively impossible (the agent's misclick can't write a state R365 considers valid without the row showing `Approved` in the grid), but the playbook exists.

---

## 13. Effort & cost summary

| Item | Estimate |
|---|---|
| Engineering effort (Travis or AI-paired) | 2 focused days for code + Phase A dry-run |
| Canary period | 3 business days |
| Full ramp | Day 5–7 |
| Anthropic vision cost (steady state) | ~$0.50–$0.72/day for 18 locations |
| GCS log storage | ~$0.50/month at 30-day TTL |
| Operator hours saved | ~30 min/day across 18 locations |

Payback in operator time: immediate post-canary. Direct cost is dominated by Anthropic, well under $25/month.

---

## 14. Sign-off checklist for reviewer

- [ ] Architecture in §4 — vision drives click, grid verifies, audit records — is the right shape
- [ ] System prompt in §7 — wording and rules are correct (in particular Rule 1 about the dropdown)
- [ ] Open decisions in §8 answered:
  - [ ] Screenshot persistence: GCS / `/tmp/` (pick one)
  - [ ] Canary location: Tampa / other (pick one)
  - [ ] Step cap: 8 / other (pick one)
  - [ ] Concurrency: sequential / parallel-4 (pick one)
  - [ ] Failure-mode UX: surface email link to operator? yes/no
  - [ ] ADR required: yes/no
- [ ] Risk register §9 — comfortable with the residual risks given mitigations
- [ ] Phased delivery §6 — comfortable with canary + ramp pacing

When all boxes are checked, I'll start Phase A.
