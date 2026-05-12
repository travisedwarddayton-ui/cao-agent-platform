# CAO Agent Platform — Technical + Business Architecture

**Owner:** Travis Dayton, Real-Time Data Solutions LLC
**Commissioned by:** Carlos de Varona (operator-owner, multi-LOB)
**Production URL:** `https://cao-agent-platform-we53kffunq-uk.a.run.app`
**Current revision:** `cao-agent-platform-00036-2xg` (Cloud Run us-east4)
**As of:** 2026-05-12

This document is the single canonical reference for what the CAO Agent
Platform *is*, *who it serves*, *how it's built*, and *what's live vs.
what isn't*. Cross-references to per-LOB design docs and to the
memory/RAG knowledge graph appear at the bottom.

---

## 1. One-paragraph TL;DR

CAO Agent Platform is a multi-LOB (line-of-business) operations
automation system. One Cloud Run service, four LOBs (Bakery, Sportsbook,
Property, Fitness), unified behind a single web dashboard and a single
agent runtime. Each LOB has its own data, its own external integrations
(Toast/R365 for bakery, Citrix/IWCS for sportsbook, etc.), and its own
specialized agents — but shares the platform's audit log,
chain-of-custody guarantees, LangGraph workflow patterns, and Anthropic
Claude-powered agents. Built for Carlos de Varona, who is the
**operator-owner of all four LOBs** and the only human in the loop.

---

## 2. Business architecture

### 2.1 Customer

**Carlos de Varona** — operator-owner of:

| LOB | Entity | Geography | Role of platform |
|---|---|---|---|
| Bakery | (private — 14 FL locations: Bird Road, Pinecrest, Quail Roost, Miramar, Coral Way, Hollywood, Ft Lauderdale, Islamorada, Kendall, …) | South Florida + Keys | Daily DSS approval automation (Toast POS ↔ R365 accounting) |
| Sportsbook | Winin (IGT PlaySports operator) | Puerto Rico | Customer deposit automation (ATH-Móvil / Cash App → IWCS) |
| Property | (private) | (TBD) | Agents only; no automation yet |
| Fitness | (private) | (TBD) | Agents only; no automation yet |

Carlos is the **operator-owner of these two entities** (bakery + sportsbook) — see memo `20260313 212901:115`. Property and Fitness exist as LOBs in the agent registry but have no dedicated workflows shipped yet.

### 2.2 Stakeholders

| Role | Who | What they touch |
|---|---|---|
| Customer / operator | Carlos | Web dashboard daily; receives audit-trail outputs |
| Engineer / owner | Travis (Madrid) | Codebase, deploys, agents, integrations |
| Discovery partner | Brooke | Initial business framing (2026-03-12 call) |
| Future ops | (none today) | Operator console for quarantine queues — designed not yet built |

### 2.3 Economic model (per-LOB)

**Bakery (CAO DSS):**
- Eliminates ~30-60 min/day of bookkeeping (cross-referencing Toast cash drawer history into R365's Deposit tab, clicking Approve on ~14 stores).
- Removes data-integrity drift class: the manual workflow had silent backend-PUT failures that broke transactions (memo `project_cao_deposit_line_missing_2026_05_09.md`).
- Surfaces operational anomalies that the manual workflow buried in $50/day "rounding": chain-wide net-sales coherence is ~14% pre-platform; strict-zero gate now blocks any approval where Toast and R365 disagree.

**Sportsbook (Winin):**
- Phase 1 deliverable: $16,425/year direct hard savings (operator time eliminated for ATH-Móvil + Cash App deposit processing) — see `docs/winin.md` and `APP_BRIEF.md` §2.
- Removes the 8pm–11pm dark hours window (humans stop, automation continues 24/7) — sportsbook can accept deposits any time.
- Strict-zero on customer balance delta: every credit either matches exactly or refuses to operator queue. Regulatory ground for IGT PlaySports requires deposit-audit-trail completeness.

**Property + Fitness:**
- No revenue model yet. Agents registered for future expansion.

### 2.4 Threat model

| LOB | Failure that matters | Defense |
|---|---|---|
| Bakery | Approving a DSS row with hidden cash variance → wrong P&L | Strict-zero gate (5 sub-gates: net mismatch, journal unbalanced, broken form, no DSS row, expected cash disagreement) + V1+V2 audit + auto-unapprove on post-condition mismatch |
| Bakery | Backend-PUT bypassing R365's Kendo dirty-check → orphan transactions | **Forbidden path** — `writeDepositInPlace`, `saveDSSDeposits`, `approveDSSEntries` deleted with tombstone comment. Only vision-typing path permitted. |
| Sportsbook | Crediting wrong customer (shared phone) | M4 multiple_matches refusal in `lookupCustomerNode` |
| Sportsbook | Double-credit on email resend | (source, transaction_ref) Mongo unique index — NOT message_id (memo: providers resend with new message_id) |
| Sportsbook | Concurrent operator action during agent flow | M2 per-customer Mongo lock (5-min TTL) |
| Sportsbook | Customer balance reported wrong | M3 two-read stable balance check (refuse on disagreement) |
| Sportsbook | Bot impersonating Carlos in IWCS audit trail | M1 operator-memo gate refuses if env = "deal approved" or empty |
| Sportsbook | First activation exposing full deposit range | M1 `WININ_MAX_DEPOSIT_CENTS` cap for $5 → $25 → $100 → $500 → unset ramp |
| Cross-cutting | UI lies about state (silent audit-write failure) | V2 audit retry-and-escalate to `audit_persist_failed` |
| Cross-cutting | UI claims "Complete" on a dropped connection | V3 SSE 15s heartbeat + client-side `streamTerminatedCleanly` flag |

---

## 3. Technical architecture — overview

### 3.1 Stack

```
                                    ┌──────────────────────────┐
                                    │   Web dashboard          │
                                    │   public/app.js + style  │
                                    │   (LOB tiles, SSE feed)  │
                                    └──────────────┬───────────┘
                                                   │ HTTPS
                                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│              cao-agent-platform  (Cloud Run, us-east4)              │
│              revision 00036-2xg, 4 GiB / 300s / min=1               │
│                                                                     │
│  Express server  (src/server.ts) — all HTTP + SSE endpoints        │
│       │                                                             │
│       ├── /api/health                  platform liveness            │
│       ├── /api/winin/health            activation-gate status       │
│       ├── /api/reconciliation/*        CAO DSS workflows            │
│       ├── /api/chat                    LOB agent loops              │
│       ├── /api/email/*                 Gmail-driven workflows       │
│       └── /api/ops/*                   operator dashboard reads     │
│                                                                     │
│  Agent runtime  (src/agents/loop.ts + tools.ts + data_rules.ts)    │
│       Anthropic Claude Opus 4.7 via SDK                             │
│       17-rule data integrity rulebook auto-prepended                │
│                                                                     │
│  LangGraph workflows  (the 12-node commit pattern, 2 instances)    │
│       src/reconciliation/dss-commit-graph.ts   ─ CAO DSS approval   │
│       src/winin/deposit-graph.ts               ─ Winin deposits     │
│                                                                     │
│  Vision agents  (Anthropic + Playwright)                            │
│       vision-approve-agent, vision-type-deposit-agent (CAO)        │
│       NotImplementedDriver until Citrix sandbox lands  (Winin)     │
└──────────────┬──────────────┬─────────────┬───────────┬────────────┘
               │              │             │           │
               ▼              ▼             ▼           ▼
        ┌──────────────┐ ┌─────────┐ ┌──────────┐ ┌────────────┐
        │ Mongo        │ │ Toast   │ │ R365 UI  │ │ IWCS via   │
        │ cao_platform │ │ POS API │ │ Playwright│ │ Citrix HDX │
        │ (34.150…)    │ │         │ │           │ │ (fail-closed)│
        └──────────────┘ └─────────┘ └──────────┘ └────────────┘

               ┌──────────────────────────────────────────────┐
               │  HiveMind RAG  (cross-machine, long-term)    │
               │  gs://hivemind-travis-memory-eu/             │
               │  LanceDB + voyage-3 1024-dim embeddings      │
               │  42 memories (today's session) +             │
               │  294 legacy rows preserved                    │
               └──────────────────────────────────────────────┘
```

### 3.2 Single-service multi-LOB

One Cloud Run service serves **all** LOBs. Per-LOB isolation lives below the service boundary:

- **Per-LOB Mongo collections** (`bakery_<slug>_*`, `winin_*`, `property_*` reserved, `fitness_*` reserved)
- **Per-LOB agents** registered in `src/agents/index.ts` (4 bakery agents, 4 sportsbook agents, 4 property agents, 4 fitness agents, plus email + executive cross-cutters)
- **Per-LOB design docs** in `docs/` (reconciliation/, sportsbook/, winin/)
- **Shared audit log** at the platform layer (`dss_approval_events` for CAO, `winin_deposit_events` for Winin — same V1+V2 schema)

This is deliberate: Carlos is one operator, sees one dashboard, expects one audit trail. The platform is **one product with four storefronts**, not four products.

### 3.3 Deployment

```
local dev  ──git push──>  GitHub  (perf-fanin-and-langgraph-2026-05-09)
                              │
                              │ gcloud builds submit
                              ▼
              Docker build → gcr.io/spring-iris-316216/cao-agent-platform:latest
                              │
                              │ gcloud run deploy --region=us-east4
                              ▼
                  Cloud Run revision N+1 → 100% traffic
                              │
                              ▼  (rollback if needed)
                  ./scripts/rollback-cao.sh  → traffic flip to prior revision
```

Region rationale (per memory `feedback_optimize_for_users_not_operator.md`): **us-east4 because the end-users are FL clients**, not Madrid where Travis works. Caught and reversed an earlier wrong-turn EU deploy on 2026-05-09.

### 3.4 Data layer

**Mongo (`cao_platform` database):**

| Collection | Purpose | Indexes |
|---|---|---|
| `bakery_<slug>_toast` | Per-bakery Toast ingest | businessDate, location |
| `bakery_<slug>_r365` | Per-bakery R365 row snapshots | date, location |
| `bakery_<slug>_cash` | Per-bakery cash-equation extracts | date |
| `dss_approval_events` | CAO audit log (cross-bakery) | date+location, approvedBy+startedAt, status+startedAt, bulkBatchId |
| `dss_preview_bundles` | Preview→commit handoff | TTL on `expiresAt` |
| `data_quality_reports` | 15-test DQ framework output | createdAt |
| `proven_cash_corpus` | 60d Approved-rows ground truth | location+date |
| `cash_rule` | Per-location OLS-fitted noise + signal threshold | location |
| `winin_deposit_events` | Winin audit log | source+transaction_ref **UNIQUE**, phone+startedAt, status+startedAt |
| `winin_customer_locks` | M2 per-customer mutex | _id (unique), `expiresAt` TTL |
| `agent_snapshots` | Materialized view cache | TTL on `expiresAt` |

**Cross-cutting facts (memory-backed, must hold in all LOBs):**
- **Source precedence**: external machine-collected data is canonical (Toast for bakery, ATH/Cash App for sportsbook). Human-entered systems (R365, IWCS) are downstream layers.
- **Strict-zero rule**: $0.005 epsilon on any cross-system reconciliation. No tolerance bands. (`feedback_cao_strict_zero_accounting.md`)
- **No backend-PUT shortcuts**: external systems are clicked through their UI, not API'd around the safety checks. (`feedback_cao_no_backend_put_approve.md`)
- **No stubs or TODOs**: every shipped surface must be real. (`feedback_no_shortcuts.md`)

### 3.5 Cross-cutting patterns shipped 2026-05-11

These are the load-bearing patterns that **every new LOB workflow must inherit**. Each has a dedicated memory in `~/.claude/projects/-Users-travisdayton/memory/`:

| Pattern | Memory | Where it's applied |
|---|---|---|
| 12-node LangGraph commit | `pattern_12_node_commit_graph.md` | CAO DSS (9 nodes, original), Winin (12 nodes, generalized) |
| V1 reasonCode in audit | `pattern_v1_v2_v3_audit_chain.md` | `dss_approval_events`, `winin_deposit_events` |
| V2 audit retry + escalate | `pattern_v1_v2_v3_audit_chain.md` | `completeAudit` node in both commit graphs |
| V3 SSE heartbeat | `pattern_v1_v2_v3_audit_chain.md` | `/api/reconciliation/workflow/stream` |
| Strict-zero gate | `pattern_strict_zero_gate.md` | overShort, balance_drift, journal D=C |
| Driver port + fail-closed | `pattern_driver_port_fail_closed.md` | `IwcsDriver` + `NotImplementedDriver` (Winin) |

---

## 4. Per-LOB sections

### 4.1 Bakery (CAO DSS) — LIVE

**Status:** Production, used daily by Carlos. Revision `cao-agent-platform-00036-2xg`.

**Integrations:**
- **Toast POS** — REST API for orders/payments/refunds. Per-bakery businessDate semantics (per-location EOD cutoff, NOT midnight UTC). Ingest path: `src/toast/ingest.ts` → `bakery_<slug>_toast`.
- **R365 (Restaurant365)** — Playwright-driven UI automation. No backend API permitted (forbidden path). Login + grid scrape + vision-typing + click-Approve. Modules: `src/r365/scraper.ts`, `src/reconciliation/dss-workflow.ts`.

**Workflow:**
1. Operator opens `/dashboard.html` → Bakery → Reconciliation tile.
2. Selects a date. Clicks "Run Reconciliation" → SSE stream enumerates candidates.
3. For each row: variance card shows Toast vs R365 deltas (net sales, cash deposit, cash drawer, journal D=C) with one of `Tied / Pending / Flagged` per line.
4. Approvable rows (all lines either Tied or Pending-recoverable) get an Approve button.
5. Click → `runDSSCommitGraph` walks 9 nodes: gate → diff → audit-pending → navigate → type deposit → vision approve → verify grid → (auto-unapprove if drift) → complete audit.
6. Strict-zero on `overShort` AND `totalDeposit` post-approve. Auto-unapproves anything that drifted.

**Key files:**
- `src/reconciliation/dss-commit-graph.ts` — 9-node LangGraph
- `src/reconciliation/approval-gates.ts` — `isApprovable` + 5 sub-gates
- `src/reconciliation/predict_post_type_overshort.ts` — pre-typing residual prediction
- `src/reconciliation/audit_store.ts` — `dss_approval_events` with V1+V2
- `src/reconciliation/vision-approve-agent.ts`, `vision-type-deposit-agent.ts`

**Agents registered:** `bakery`, `bakery-sales`, `bakery-menu`, `bakery-labor`, `bakery-finance`, `bakery-reconciliation`.

**Veracity tooling:**
- `scripts/verify-veracity-fixes.ts` — post-deploy probe confirming V1 reasonCode persistence
- `scripts/list-reconciliation-candidates.ts` — daily "what's approvable today"
- `scripts/data-quality-audit.ts`, `scripts/run-data-quality.ts` — 15-test DQ framework
- `scripts/fit-cash-rules.ts` — OLS per-location noise-floor fitting
- `scripts/rollback-cao.sh` — one-liner traffic flip

### 4.2 Sportsbook (Winin) — INFRASTRUCTURE LIVE, IWCS WRITE FAIL-CLOSED

**Status:** Full infrastructure deployed in `00036-2xg`. IWCS write path refuses via `NotImplementedDriver`. **No customer balance can move** until 5 activation gates close.

**Activation gates** (`docs/winin-activation.md`):
1. `WININ_OPERATOR_MEMO` env (Carlos assigns bot nickname distinct from his own "deal approved")
2. Secret Manager: `winin-citrix-{username,password}`
3. Secret Manager: `winin-iwcs-{username,password}`
4. `src/winin/iwcs-driver-citrix.ts` shipped + `resolveIwcsDriver()` updated
5. `gmail-oauth-token-accounting` secret

**Plus three pipeline plumbing items:**
- G-5: 2-3 redacted `.eml` samples per source (for parser regex)
- G-4: a real test customer phone
- G-3: IWCS promo dropdown literals

**Integrations:**
- **Gmail** (`accounting@winpr.pr`) — OAuth refresh-token, watch-or-poll for new deposit emails.
- **Citrix Workspace + IWCS** ("the badger" per Carlos) — vision-agent-driven UI per memo `20260428:189-191` ("the only way to do it is for to use AI's vision capabilities"). VPN required (`feedback_cao_no_backend_put_approve.md` analog).
- **VPN gateway** — `project_winin_vpn_gateway.md` — always-on us-central1 GCE VM running openfortivpn so Cloud Run can reach Winin's StoreFront via VPC egress.

**Workflow (per the canonical 2026-03-18 Zoom walkthrough, memo `20260318 182145:83-101`):**
1. Email lands in `accounting@winpr.pr` from ATH-Móvil (`@athmovil.com` / `@evertec.com`) or Cash App (`@cash.app` / `@square.com`).
2. Source router (component B) → Parser (C1 ATH-Móvil or C2 Cash App, both blocked on G-5 .eml samples) → DepositCandidate.
3. Idempotency gate on `(source, transaction_ref)` — Mongo unique index enforces atomically.
4. Per-customer Mongo lock (M2) — atomic mutex on `customer_phone`, 5-min TTL.
5. `runWininDepositGraph` walks 12 nodes: gate → audit-pending → acquire lock → VPN → Citrix → IWCS → lookup (phone, refuse on multiple_matches) → verify name (exact, no fuzzy) → navigate to Adjust Funds (refuse on Manage Payments) → submit top-up → read ledger ref → verify balance delta (strict-zero, M3 stable read) → complete audit (V1+V2 + release lock).
6. Confirmation reply (component G, bilingual Spanish-primary) on email thread.

**Hard guardrails (Tier-3 anti-requirements):**
1. Never click `Manage Payments` (Carlos's self-correction at memo line 85-87 is the source).
2. Never look up by name — phone is primary key.
3. Never credit on name mismatch — refuse + quarantine.
4. Never collapse the two parsers — separate regex per source.
5. Never use Spanish for operator audit trail — customer-facing reply only.

**Hardening mitigations (M1-M7, shipped commit `1d14d65`):** see `docs/winin-hardening-proofs.md` for logical proofs.

**Agents registered:** `sportsbook`, `sportsbook-finance`, `sportsbook-compliance`, `sportsbook-marketing`.

**Key files:**
- `src/winin/deposit-graph.ts` — 12-node LangGraph
- `src/winin/audit_store.ts` — `winin_deposit_events` + `winin_customer_locks` + V1+V2
- `src/winin/iwcs-driver.ts` — interface + `NotImplementedDriver` + `IWCS_LITERALS` env-driven labels + `readBalanceStable`
- `src/winin/source-router.ts` — ATH/Cash routing + phishing defense (`$` anchors)
- `src/winin/idempotency.ts` — (source, transaction_ref) dedup
- `scripts/winin-test-run.ts` — end-to-end fail-closed verification against prod

### 4.3 Property — AGENTS REGISTERED, NO LOB CODE

**Status:** Agents registered in `src/agents/index.ts`. No LOB-specific code shipped.

**Agents registered:** `property`, `property-finance`, `property-ops`, `property-leasing`.

When LOB work begins, the expected build order:
1. Identify external integrations (PMS? rent ledger? bank feeds?).
2. Apply the 5 cross-cutting patterns (12-node commit, V1+V2+V3, strict-zero, driver port, idempotency).
3. Mongo collections: `property_<slug>_*`.

### 4.4 Fitness — AGENTS REGISTERED, NO LOB CODE

**Status:** Identical to Property — agents only.

**Agents registered:** `fitness`, `fitness-finance`, `fitness-ops`, `fitness-marketing`.

### 4.5 Cross-LOB agents

- **Email** — Gmail integration for compliance digest + email-driven workflows. See `src/compliance/digest.ts`, `extractor.ts`.
- **Executive** — cross-LOB executive summary agent. Roll-up across all 4 LOBs.

---

## 5. Operational runbook

### 5.1 Daily ops (Carlos)

**Bakery morning workflow:**
1. Open dashboard → Bakery → Reconciliation.
2. Pick yesterday's date (Toast businessDate semantics — late-night orders may not appear until store EOD).
3. Run Reconciliation → review variance cards.
4. Approve clean rows (one click each, or "Approve all clean").
5. Each approval writes to `dss_approval_events` with structured reasonCode.

### 5.2 Engineering ops (Travis)

**Deploy:**
```bash
git push origin perf-fanin-and-langgraph-2026-05-09
gcloud builds submit --config=cloudbuild.yaml --project=spring-iris-316216 .
gcloud run deploy cao-agent-platform --image=gcr.io/spring-iris-316216/cao-agent-platform:latest --region=us-east4 --project=spring-iris-316216 --quiet
```

**Rollback:**
```bash
./scripts/rollback-cao.sh                       # to immediately-prior revision
./scripts/rollback-cao.sh cao-agent-platform-00035-vmt    # to specific revision
```

**Smoke test:**
```bash
URI=$(gcloud secrets versions access latest --secret=cao-mongo-uri --project=spring-iris-316216)
MONGO_URI="$URI" npx tsx scripts/winin-test-run.ts       # Winin end-to-end fail-closed
MONGO_URI="$URI" npx tsx scripts/verify-veracity-fixes.ts # CAO V1 reasonCode probe
```

**Health checks:**
```bash
curl https://cao-agent-platform-we53kffunq-uk.a.run.app/api/health
curl https://cao-agent-platform-we53kffunq-uk.a.run.app/api/winin/health
```

### 5.3 Winin activation procedure

When Carlos delivers all 5 unblock items, follow `docs/winin-activation.md`:

1. Add 5 secrets to Secret Manager
2. Bind secrets + set `WININ_OPERATOR_MEMO` on Cloud Run
3. Ship the real Citrix driver (`src/winin/iwcs-driver-citrix.ts`) + update `resolveIwcsDriver()`
4. Smoke test against test phone with `WININ_LIVE=true` on a canary revision
5. Final flip: `WININ_LIVE=true` env on the production service
6. **Activation ramp** via `WININ_MAX_DEPOSIT_CENTS`: $5 → $25 → $100 → $500 → unset over the first week

**Rollback** = `--remove-env-vars WININ_LIVE`. Graph instantly returns to refusing.

---

## 6. Test + verification posture

| Layer | Tests | Tool |
|---|---|---|
| Unit | 95 passing (37 CAO + 47 Winin + others) | vitest |
| Type | `tsc --noEmit` clean | TypeScript |
| Live smoke (CAO) | `scripts/verify-veracity-fixes.ts` | reads `dss_approval_events` from prod, asserts reasonCode populated |
| Live smoke (Winin) | `scripts/winin-test-run.ts` | end-to-end fail-closed against prod, asserts vpn_failed + audit row written |
| Operational | `/api/health`, `/api/winin/health` | report truthful activation state |
| Audit (longitudinal) | direct Mongo queries | structured `reasonCode` enables operational dashboards |

**Today's verified prod invariants:**
- `dss_approval_events`: 9 historical rows, **0 orphan pending**
- `winin_deposit_events`: 2 test rows, both with `reasonCode='vpn_failed'`
- `winin_customer_locks`: TTL index `expiresAt_1` in place, 0 active locks
- M2 lock acquire+release works end-to-end (verified by test-run script)
- V1 reasonCode populated on every new audit row

---

## 7. RAG + memory architecture

**Per-machine markdown memory:**
`~/.claude/projects/-Users-travisdayton/memory/*.md` — frontmatter (`name`, `description`, `type`) + body. `MEMORY.md` is the one-line index loaded into context each session.

**Cross-machine HiveMind RAG:**
- LanceDB on `gs://hivemind-travis-memory-eu/memories.lance/` (Madrid)
- voyage-3 1024-dim embeddings, input_type=document on write / query on read
- CLI: `~/.claude/hivemind/hivemind {recall,sync,list,get,regen}`
- Auto-bootstrapping: `_table()` creates the table with current schema on first use
- Sync model: write the markdown, run `hivemind sync`, embed + upsert
- **42 memories live as of 2026-05-12**, plus 294 legacy rows preserved in `memories_legacy`

**Reusable-pattern memories shipped today:**
- `pattern_12_node_commit_graph.md` — the LangGraph shape
- `pattern_v1_v2_v3_audit_chain.md` — audit hardening trio
- `pattern_driver_port_fail_closed.md` — fail-closed integration shipping
- `pattern_strict_zero_gate.md` — books-tie-to-cent rule
- `reference_toast_r365_logic_inventory.md` — module-level reuse catalog
- `reference_project_dag.md` — codebase DAG with mermaid + reverse-deps
- `project_cao_session_2026_05_11.md` — eight-commit session record

Future Claude sessions on any of Travis's machines `hivemind recall` against this corpus.

---

## 8. Roadmap

**Immediate (this week):**
- Carlos delivers the 5 Winin unblock items (`docs/winin-activation.md`)
- Citrix HDX feasibility spike (memo 20260428:191 suggests vision-agent-only — confirm before estimating driver effort)
- Ship `src/winin/iwcs-driver-citrix.ts` once spike resolved
- Activation ramp $5 → $500 → unset

**Phase 2 (next 30-60 days):**
- Component G (Winin confirmation replier) — bilingual Spanish-primary
- Component H (operator console) — quarantine queues for 4 streams (parser failures, name mismatches, IWCS DOM changes, VPN/Citrix flap)
- Component A (Winin inbox listener) — Gmail watch or poll, dedup by message_id
- Property LOB integrations (pending business definition)
- Fitness LOB integrations (pending business definition)

**Phase 3 (longer):**
- Auto-sync hook in `~/.claude/settings.json` for HiveMind (`Stop` hook runs `hivemind sync`)
- Cross-LOB executive dashboard
- Compliance digest agent surfacing real findings (not just digest)
- Contra integration if/when Travis wants to share the agent runtime across tenants (`project_contra_agentic_integration.md`)

**Anti-roadmap (deliberately NOT on the plan):**
- Backend-PUT shortcuts for R365 or IWCS — forbidden in perpetuity
- Best-guess regex for unseen email formats — quarantine instead
- Tolerance bands on accounting reconciliation — strict-zero only
- Spanish on the operator audit trail (customer-facing only)
- Auto-pick on ambiguous customer matches — operator disambiguates
- Vision-agent driving "Manage Payments" — refuse hard

---

## 9. Reference index

**Per-LOB design:**
- `docs/reconciliation/` — CAO bakery reconciliation design
- `docs/sportsbook/` — sportsbook-wide design
- `docs/winin.md` — Winin design rationale
- `docs/winin-deposit-graph.md` — Winin 12-node sketch
- `docs/winin-hardening-proofs.md` — M1-M7 logical proofs
- `docs/winin-activation.md` — Winin 5-gate activation runbook

**Patterns (memory + repo):**
- Memory dir: `/Users/travisdayton/.claude/projects/-Users-travisdayton/memory/`
- HiveMind: `gs://hivemind-travis-memory-eu/`
- Recall: `~/.claude/hivemind/hivemind recall "<query>"`

**Production:**
- Service: `cao-agent-platform` @ Cloud Run us-east4 in `spring-iris-316216`
- URL: `https://cao-agent-platform-we53kffunq-uk.a.run.app`
- Mongo: `mongodb://cao:****@34.150.223.29:27017/cao_platform` (secret `cao-mongo-uri`)
- GitHub: `travisedwarddayton-ui/cao-agent-platform`
- Current branch: `perf-fanin-and-langgraph-2026-05-09`

**Cross-cutting feedback / rules (always apply):**
- `feedback_cao_strict_zero_accounting.md` — strict zero, no bands
- `feedback_cao_no_backend_put_approve.md` — vision-typing only
- `feedback_no_shortcuts.md` — no stubs, no TODOs
- `feedback_destructive_actions.md` — confirm before db drops
- `feedback_optimize_for_users_not_operator.md` — region for users not me
- `feedback_gcloud_deletions.md` — projects that must never be deleted
- `project_cao_data_precedence.md` — Toast canonical, R365 derived
- `project_cao_toast_businessdate.md` — per-location EOD cutoff
- `project_cao_data_rulebook.md` — 17 generalized integrity rules
