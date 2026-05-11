# Winin Deposit Graph — LangGraph Sketch

**Status:** Sketch only. No implementation yet. Tests in
`tests/winin-deposit-graph.test.ts` codify every requirement below and
will fail until `src/winin/deposit-graph.ts` is built.

**Source of truth — every requirement is anchored to memo evidence:**

| Citation | Memo file | What's there |
|---|---|---|
| `20260318 182145:83-101` | Canonical Zoom screen-share walkthrough | Verbatim 7-stage IWCS clickpath in Carlos's own words |
| `20260318 182145:85-87` | Same | Carlos's self-correction "manage payments. No, I'm sorry. adjust fans" — origin of the hard `wrong_screen` guardrail |
| `20260318 182145:95-96` | Same | "**deal approved.** That's my, that's my nickname" — operator memo is **per-staff**, bot must NOT impersonate |
| `20260318 113605:27` | Memo of intent | Operator memo records "who did it" — confirms per-staff semantics |
| `20260422 151804:4` | Pre-Zoom prelude | "no I will I will need the VPN" — VPN is non-negotiable |
| `20260428:189` | Bakery side | "no API to get around Citrix" — same architectural constraint applies |
| `20260313 212901:115` | Retainer call | Carlos = legal operator-owner of both entities |
| `20260312 183259:307-314` | Brooke discovery | PR market Spanish-default — customer reply is Spanish primary |

Plus structural anchors:

- `~/winin-corpus/architecture.md` §3 — component contracts A–I
- `~/winin-corpus/architecture.md` §4.6 — Tier-3 anti-requirements
- `~/winin-corpus/findings.md` "Canonical reconciliation flow" — extracted steps

---

## 1. Scope

This document covers **only the IWCS Top-Up Agent (component F)** — the
sole novel-logic component in the pipeline. Components A (Inbox), B
(Router), C1/C2 (Parsers), D (Idempotency), E (Queue), G (Confirmer),
H (Operator console), and I (Audit log) are plumbing and live outside
the graph. The graph **receives** a validated `DepositCandidate` from
upstream and **emits** a terminal `TopUpResult`.

This mirrors the CAO pattern: the DSS commit graph
(`src/reconciliation/dss-commit-graph.ts`) is also the single
novel-logic component, with email/grid/preview as plumbing.

---

## 2. Why a LangGraph here (and not in components A–E, G–I)

Components A–E and G–I are linear plumbing — each has one
predecessor and one successor, no branching, no rollback. They belong
in plain async functions.

Component F has:

- **8 explicit fail-closed transitions** (VPN, Citrix, IWCS, customer,
  name, screen, form, submit) — exactly the shape a state graph
  expresses cleanly.
- **A post-action verification** (balance delta) with a distinct
  recovery path (operator flag — there is **no** un-top-up API,
  unlike CAO's auto-unapprove).
- **A pre-write refusal gate** (`WININ_OPERATOR_MEMO` unset → refuse).
- **A chain-of-custody audit row** that must be pre-written, updated
  on terminal state, and never lost.

These are the same five properties that justified LangGraph for the
DSS commit pipeline.

---

## 3. State shape

Mirrors the CAO `CommitState` annotation pattern. Single `Annotation.Root`
because the graph runs in one process — no serialization boundary.

```ts
const DepositState = Annotation.Root({
  // ─── Inputs (immutable per run) ─────────────────────────────────────────
  candidate:         Annotation<DepositCandidate>(),     // from upstream parser
  operatorMemo:      Annotation<string>(),               // env WININ_OPERATOR_MEMO
  user:              Annotation<{ userId; name; email }>(),

  // Non-serializable resources held by the graph
  citrixSession:     Annotation<CitrixSession | null>(),
  iwcsPage:          Annotation<IwcsPage | null>(),      // wrapper over Citrix HDX
  sink:              Annotation<EventSink>(),

  // ─── Progressively populated ────────────────────────────────────────────
  auditEventId:      Annotation<string | null>(),
  iwcsCustomer:      Annotation<IwcsCustomerRecord | null>(),
  balanceBefore:     Annotation<number | null>(),
  ledgerRef:         Annotation<string | null>(),
  balanceAfter:      Annotation<number | null>(),
  screenshotUri:     Annotation<string | null>(),

  // ─── Terminal verdict ───────────────────────────────────────────────────
  outcome:           Annotation<'saved' | 'failed' | 'quarantined' | null>(),
  reasonCode:        Annotation<WininDepositReason | null>(),
  reason:            Annotation<string | null>(),
});
```

`balanceBefore` is captured at lookup time so the post-submit
verification has a baseline (architecture.md §3.F idempotency check:
"re-read customer balance and compare delta to expected amount").

---

## 4. Reason-code taxonomy

One union, persisted to the audit log (same V1 pattern shipped for CAO
today). Every terminal state writes one of these.

```ts
export type WininDepositReason =
  | 'saved'                          // happy path

  // ─── Pre-action refusals (no IWCS state touched) ────────────────────────
  | 'operator_memo_unset'            // env not set; bot has no nickname
  | 'audit_pending_failed'           // Mongo down on entry

  // ─── Connectivity (F.1 in architecture.md) ──────────────────────────────
  | 'vpn_failed'                     // FortiGate didn't establish
  | 'citrix_failed'                  // Citrix Workspace launch failed
  | 'iwcs_launch_failed'             // "the badger" didn't load

  // ─── Customer matching (F.2, F.3) ───────────────────────────────────────
  | 'customer_not_found'             // phone lookup returned nothing
  | 'name_mismatch'                  // exact name compare failed

  // ─── Navigation guardrail (F.4) ─────────────────────────────────────────
  | 'wrong_screen'                   // landed anywhere other than Adjust Funds

  // ─── Form + submit (F.5, F.6, F.7) ──────────────────────────────────────
  | 'form_load_failed'               // Top up of credit account didn't open
  | 'submit_failed'                  // Adjust account click didn't register
  | 'ledger_ref_missing'             // post-submit, ref read-back blank

  // ─── Post-action verification ───────────────────────────────────────────
  | 'balance_drift'                  // delta != amount (suspect; needs operator)

  // ─── Audit persistence (V2 pattern from CAO) ────────────────────────────
  | 'audit_persist_failed';          // Mongo down on terminal write
```

`already_processed` is **not** a graph reason code — the idempotency
gate (component D) short-circuits before the graph ever runs and emits
its own outcome to the queue.

---

## 5. Nodes

Twelve nodes. Each one does exactly one thing. Inputs and outputs are
strictly typed via the state annotations.

| # | Node | Memo anchor | Reads | Writes | Can refuse with |
|---|---|---|---|---|---|
| 1 | `runGate` | architecture.md §4.6 | `candidate`, `operatorMemo` | — | `operator_memo_unset` |
| 2 | `recordAuditPending` | architecture.md §3.I | `candidate`, `user` | `auditEventId` | `audit_pending_failed` |
| 3 | `connectVpn` | `20260422 151804:4` | — | `citrixSession`(empty) | `vpn_failed` |
| 4 | `launchCitrix` | `20260318 182145:84` | `citrixSession` | `citrixSession` | `citrix_failed` |
| 5 | `launchIwcs` | `20260318 182145:83` ("the badger") | `citrixSession` | `iwcsPage` | `iwcs_launch_failed` |
| 6 | `lookupCustomer` | `20260318 182145:84`, anti-req §4.6.2 | `iwcsPage`, `candidate.customer_phone` | `iwcsCustomer`, `balanceBefore` | `customer_not_found` |
| 7 | `verifyName` | `20260318 182145:84-85`, anti-req §4.6.3 | `iwcsCustomer`, `candidate.customer_name` | — | `name_mismatch` |
| 8 | `navigateToTopUp` | `20260318 182145:85-89`, anti-req §4.6.1 | `iwcsPage` | `iwcsPage` (on Top up form) | `wrong_screen`, `form_load_failed` |
| 9 | `submitTopUp` | `20260318 182145:90-99` | `iwcsPage`, `candidate`, `operatorMemo` | `screenshotUri` | `submit_failed` |
| 10 | `readLedgerRef` | architecture.md §3.F.7 | `iwcsPage` | `ledgerRef`, `screenshotUri` | `ledger_ref_missing` |
| 11 | `verifyBalanceDelta` | architecture.md §3.F idempotency | `iwcsPage`, `balanceBefore`, `candidate.amount_cents` | `balanceAfter` | `balance_drift` |
| 12 | `completeAudit` | (V1+V2 pattern from CAO 4cba771) | `auditEventId`, `outcome`, `reasonCode`, `reason` | — | `audit_persist_failed` |

### Node-by-node assertions (from memo)

**Node 1 — runGate (refuse to act if operator memo is unset)**

> Memo `20260318 182145:95-96`: "the deal approved. That's my, that's
> my nickname."

If `operatorMemo` is empty / null / equal to a known human nickname,
refuse. Until Carlos assigns the bot a distinct nickname, the agent
must not write to IWCS. The Tier-3 guardrail in architecture.md §4.6
explicitly says "Until assigned, the agent must refuse to write."

**Node 6 — lookupCustomer (phone primary key only)**

> Memo `20260318 182145:84` (paraphrased in findings.md): "search by
> **mobile number** (primary key)"

Anti-requirement §4.6.2: "Never look up by name." The lookup must use
`candidate.customer_phone` and that field must match the PR mobile
format (`9XX-XXX-XXXX` per memo line about "nine, three, nine").
Lookup must **also** read and store the current credit balance so
node 11 has a baseline.

**Node 7 — verifyName (exact match, no fuzzy)**

> Memo `20260318 182145:84`: "name on record matches name in email"

Anti-requirement §4.6.3: "Never credit on name mismatch (refuse +
quarantine)." Normalize both sides (trim whitespace, collapse multiple
spaces, lowercase) and require **exact** equality. No Levenshtein, no
"close enough." On mismatch, the node must populate `reason` with both
the IWCS name and the email name so the operator console can show a
side-by-side.

**Node 8 — navigateToTopUp (the canonical guardrail)**

This is where memo `20260318 182145:85-87` lives — Carlos's literal
self-correction:

> "And I will go to **manage payments**. No, I'm sorry. I will go to
> **adjust fans**. And then I would do a **financial adjustment**.
> I would do **top up of credit account**."

The node must:

1. Click `Wallet`
2. Click `Adjust Funds` (NOT `Manage Payments`)
3. Click `Financial Adjustment`
4. Click `Top up of credit account`

After each click, assert the current screen title against the expected
target. Any deviation refuses with `wrong_screen`. Anti-req §4.6.1:
"Never click Manage Payments."

**Node 9 — submitTopUp (form fields, exact literals)**

Memo `20260318 182145:90-99` enumerates the five fields:

| Field | Memo line | Source | Notes |
|---|---|---|---|
| Amount | 90 ("the four dollars") | `candidate.amount_cents / 100` | format `$X.XX` |
| Source dropdown | 91 ("the actual movies") | `candidate.source` | exact IWCS dropdown literal — **TBD on first real run** (likely `ATH-Móvil` or `ATH Móvil`) |
| Date | 92 ("the date, which was today") | `now()` in `America/Puerto_Rico` | format must match IWCS — verify on first run |
| Time | 94 ("one 27 p.m.") | `now()` in `America/Puerto_Rico` | format must match IWCS |
| Operator memo | 95-96 ("the deal approved... my nickname") | `operatorMemo` (the bot's assigned nickname, from env) | **literal**, no transformation |
| Submit button | 99 ("Adjust account") | — | exact button label |

The source dropdown literal is the one field that cannot be locked
from the memo alone (Carlos paraphrased it as "actual movies" — the
whisper transcription of "ATH-Móvil"). On first live run, the node
must read the dropdown options, log all literals, and only proceed if
exactly one of them case-insensitive-matches `candidate.source`. If
zero or more than one match, refuse with `form_load_failed` and dump
the dropdown literals to the operator console.

**Node 11 — verifyBalanceDelta (the strict-zero check)**

Architecture.md §3.F idempotency check:

> "post-submit, re-read customer balance and compare delta to expected
> amount. If delta != amount → flag as suspect, do not emit success."

Strict-zero applies here verbatim (architecture.md §1: "Strict-zero
variance (per `feedback_cao_strict_zero_accounting`) applies here
verbatim"). The check is:

```
|balanceAfter - balanceBefore - candidate.amount_dollars| ≤ $0.005
```

If the delta is anything other than the requested amount within half a
cent, the row goes to `balance_drift`. **Unlike CAO**, there is no
auto-rollback — IWCS has no un-top-up API. The audit row is marked
failed with the suspect delta in `reason`, and the operator console
gets a high-priority alert (the customer's balance is now wrong).

---

## 6. Edge wiring

```
START
  └─→ runGate
        ├─ ok       → recordAuditPending
        └─ refused  → completeAudit
  recordAuditPending
        ├─ ok       → connectVpn
        └─ refused  → completeAudit
  connectVpn
        ├─ ok       → launchCitrix
        └─ refused  → completeAudit
  launchCitrix
        ├─ ok       → launchIwcs
        └─ refused  → completeAudit
  launchIwcs
        ├─ ok       → lookupCustomer
        └─ refused  → completeAudit
  lookupCustomer
        ├─ ok       → verifyName
        └─ refused  → completeAudit
  verifyName
        ├─ ok       → navigateToTopUp
        └─ refused  → completeAudit
  navigateToTopUp
        ├─ ok       → submitTopUp
        └─ refused  → completeAudit
  submitTopUp
        ├─ ok       → readLedgerRef
        └─ refused  → completeAudit
  readLedgerRef
        ├─ ok       → verifyBalanceDelta
        └─ refused  → completeAudit
  verifyBalanceDelta
        ├─ ok       → completeAudit (outcome='saved')
        └─ drift    → completeAudit (outcome='failed', reasonCode='balance_drift')
  completeAudit
        └─→ END
```

Same shape as `dss-commit-graph.ts`: one router per node returning
`'next'` or `'complete_audit'`; one terminal `complete_audit` →
`END` edge. No back-edges. No loops. Every transition is explicit.

`completeAudit` carries the V2 retry-and-escalate semantics from CAO:
3 retries with exponential backoff; on permanent Mongo failure, flip
outcome to `failed` with `reasonCode='audit_persist_failed'` and an
explicit warning that IWCS may already show the credit but the audit
row is missing.

---

## 7. What's deliberately NOT in the graph

- **Email parsing** — components C1/C2, blocked on G-5 sample emails.
  Until samples exist, parsers are interface-only.
- **Idempotency check** — component D, runs before the graph; the
  graph assumes its `candidate` input is already deduped.
- **Confirmation reply** — component G, runs after the graph on
  `outcome='saved'`. Separate plumbing.
- **Multi-deposit-per-email** — architecture.md §6: "one per email."
  The graph contract is one DepositCandidate → one outcome.
- **Auto-rollback** — not possible without an IWCS un-top-up API. The
  `balance_drift` path emits a failed audit row and flags the
  operator; no automated reversal.
- **Promo handling** — architecture.md Phase 9, blocked on G-3
  catalog. Not part of the graph's initial shape.
- **Vision agent (Anthropic Claude + screenshots)** — the IWCS UI is
  delivered through Citrix HDX, which Playwright cannot drive
  directly. The Citrix session layer (`citrixSession`) abstracts over
  the actual driver choice (Selenium + custom Citrix client, or a
  vision agent driving the Citrix HDX viewport). That decision is
  separate from the graph shape.

---

## 8. How this graph relates to CAO's

| Property | CAO `dss-commit-graph.ts` | Winin `deposit-graph.ts` |
|---|---|---|
| Novel-logic component | DSS commit | IWCS top-up |
| Number of nodes | 9 | 12 |
| Pre-action gate | `runGate` (strict-zero + 5 sub-gates) | `runGate` (operator memo set) |
| Pre-write audit | `recordAuditPending` | `recordAuditPending` |
| Action layer | `typeDeposit` + `visionApprove` | `navigateToTopUp` + `submitTopUp` |
| Post-action verify | `verifyGrid` (overShort = 0) | `verifyBalanceDelta` (delta = amount) |
| Failure recovery | `autoUnapprove` (R365 has unapprove API) | none — operator flag (IWCS has no un-top-up) |
| Audit completion | `completeAudit` (V1 reasonCode + V2 retry) | `completeAudit` (same semantics) |
| Reason-code taxonomy | `CommitFailReason` (12 codes) | `WininDepositReason` (14 codes) |

Two graphs, one pattern. The veracity + reliability fixes shipped for
CAO today (V1 reasonCode persistence, V2 audit-failure escalation, V3
SSE heartbeat) all transfer to Winin without modification.

---

## 9. Build order (after this sketch is accepted)

1. Write `src/winin/audit_store.ts` — `winin_deposit_events` collection
   with V1 schema (status, reasonCode, errorMessage) from day one.
2. Write `src/winin/deposit-graph.ts` — 12 nodes, all stubs returning
   their refusal codes. Wire the edges. Tests should pass for
   refusal-path scenarios but fail for happy path.
3. Write the Citrix/IWCS driver interface (`src/winin/iwcs-driver.ts`)
   — what `iwcsPage.click()`, `.findCustomerByPhone()`,
   `.readBalance()`, etc. look like, decoupled from any concrete
   implementation (Selenium / vision agent / mock).
4. Implement each node against a mocked driver. Tests for the happy
   path now pass.
5. Build the real Citrix/IWCS driver behind the same interface.
   Smoke-test against a real IWCS sandbox if Carlos provides one;
   otherwise run end-to-end against the mock first and ship behind a
   `WININ_DRY_RUN=true` env flag.
6. Wire the graph into components D → E → F → G as architecture.md §5
   specifies.

Phase 1 (steps 1–4) is ~3 days of work and produces a fully tested
graph that can be exercised against a mocked IWCS — no live
dependencies.

---

## 10. Acceptance criteria for this sketch

The sketch is accepted when:

- [ ] Every node in §5 has a 1:1 test in
  `tests/winin-deposit-graph.test.ts`.
- [ ] Every anti-requirement (Tier-3 guardrails, architecture.md §4.6)
  has a test that **proves the guardrail fires** when violated.
- [ ] Every reason code in §4 is exercised by at least one test.
- [ ] The happy path is a single end-to-end test that walks all 12
  nodes and asserts `outcome='saved'`.
- [ ] Travis has reviewed and approved the node decomposition before
  any production code is written.
