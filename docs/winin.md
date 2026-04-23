# Winin Sportsbook Deposit Reconciliation

**Status:** Phase 1 read-only (email → verify → propose → approve); execute
path scaffolded but write-disabled until safety review lands.
**Owner:** Travis Dayton, Real-Time Data Solutions LLC
**Commissioned by:** Carlos de Varona, Winin Sportsbook (Puerto Rico)
**Upstream context:** see [`APP_BRIEF.md`](../APP_BRIEF.md) §2 Sportsbook.

This document explains *why* the Winin workflow was built the way it was.
The worker-side [`workers/winin-citrix/README.md`](../workers/winin-citrix/README.md)
covers operational detail (install / configure / run). This document is
the architectural-decision log.

---

## 1. Context

Winin is an IGT PlaySports operator serving Puerto Rico. Customer wallet
operations — deposits, withdrawals, voucher issuance — are performed
through an internal tool called **IWCS (Integrated Wallet & Cashier System)**,
exposed to operators via Citrix Workspace / HTML5 Receiver. There is no
vendor-accessible backend API; Citrix is the only channel.

Today, customer deposits arrive via email to an `accounting@winpr.*`
mailbox. A human operator (Carlos) opens each email, extracts name /
phone / amount / promo code, opens IWCS, looks up the customer by phone,
types a deposit note ("`Customer Name M/D/YYYY h:MM AM`"), enters the
amount, and submits. This is ~5 minutes per deposit and bounds the hours
the sportsbook can accept deposits at all (the team stops at 11pm —
documented in `APP_BRIEF.md` §2 as "11pm–9am dark hours").

The economic case is in `APP_BRIEF.md` — Phase 1 Sportsbook deliverables
target $16,425 annually in direct hard savings and removal of dark hours.

## 2. Mission

Automate the mechanical parts of deposit processing (email parsing,
customer lookup, amount + note preparation) while keeping a **human
approval gate** for every wallet mutation. The system must:

1. Never move money without an authenticated human clicking Approve.
2. Capture exactly what the human approved (amount + note) on an
   immutable audit trail.
3. Work around the fact that there is no IGT backend API — IWCS is only
   reachable through the Citrix UI.
4. Reuse the existing CAO agent platform so the operator lives inside
   the tile-based dashboard they already use.

## 3. User Workflow (What Carlos Sees)

1. Opens the **CAO dashboard** → Sportsbook → **Finance** tile.
2. First time: sees a **Connect deposit inbox** panel, goes through
   Google OAuth consent for the `accounting@winpr` mailbox. Refresh
   tokens are saved server-side; no re-consent needed.
3. Steady state: the tile shows a **ledger** populated by the Winin
   worker. Each row is one email, with:
   - **Email** — sender address + timestamp + message id
   - **Name** — extracted from email, with `✓ matches IWCS` or
     `⚠ phone not in IWCS` next to it
   - **Value (email)** — the email's requested amount, read-only
   - **Sportsbook Value** — editable input pre-filled with the email
     amount; Carlos confirms or overrides before approving
   - **Note** — editable input pre-filled with `Customer Name
     M/D/YYYY h:MM AM`; Carlos confirms or edits
   - **Status** · **Approve / Reject** buttons
4. Carlos clicks **Approve**. The current amount + note values are
   captured on the proposal doc as `approvedAmount` / `approvedNote`.
5. The worker (separate mode, polls for approved rows) picks it up,
   drives IWCS through Citrix, enters the approved amount + note,
   submits, captures a screenshot, reports the transaction ID + balance
   delta back to the ledger.

Mismatches (phone not found, name mismatch) cannot be approved — the
Approve button is disabled client-side and the server rejects the
action server-side even if someone bypasses the UI.

## 4. Architecture

```
    ┌─ Browser (Carlos) ─────────────────────────────────────────────────┐
    │  dashboard.html → Sportsbook → Finance tile                        │
    │  renderWininLedger() polls /api/winin/deposits every 4s            │
    └───────────────────────────┬────────────────────────────────────────┘
                                │ session cookie
    ┌─ CAO Express server ──────▼────────────────────────────────────────┐
    │                                                                    │
    │  /api/winin/deposits        /api/winin/emails                      │
    │    GET list                   GET config                           │
    │    POST submit [w]            POST config                          │
    │    POST :id/approve           GET connect-url                      │
    │    POST :id/reject            GET unprocessed [w]                  │
    │    POST :id/executed [w]      POST :id/processed [w]               │
    │                                                                    │
    │  src/winin/       store.ts · emails.ts · user_config.ts            │
    │  src/email/       oauth.ts · gmail.ts (existing, reused)           │
    │  MongoDB          winin_deposits · winin_deposit_source            │
    │  Disk             tokens/<userId>/<accountId>.token.json           │
    └──────────┬────────────────────────┬────────────────────────────────┘
               │ worker token            │ Gmail API (using refresh token)
    ┌──────────▼──────────┐   ┌──────────▼──────────┐
    │  Winin worker VM    │   │  Google Gmail       │
    │  Python + Playwright│   │  accounting@winpr   │
    │  claude-opus-4-7    │   └─────────────────────┘
    │  vision loop        │
    └──────────┬──────────┘
               │ HTTPS + HDX/ICA
    ┌──────────▼───────────────────────┐
    │  Citrix StoreFront + HTML5       │
    │  published app: IWCS (canvas)    │
    └──────────────────────────────────┘

    [w] = accepts X-Winin-Worker-Token in addition to session cookie
```

### Component responsibilities

| Component | Lives in | Role |
|---|---|---|
| Ledger UI | `public/app.js` `renderWininLedger` | Live table of proposals; approve/reject click path; setup panel when no inbox connected |
| Ledger store | `src/winin/store.ts` | `submitProposal`, `approveProposal`, `rejectProposal`, `recordExecution`, `listProposals`, `summarizeDay` |
| Email relay | `src/winin/emails.ts` | `fetchWorkerDepositEmails` wraps existing `fetchGmailMessages`; `markGmailMessageRead` removes UNREAD label |
| Source config | `src/winin/user_config.ts` | Singleton `{_id:"source"}` Mongo doc: which linked account is the deposit inbox |
| Agent prompt | `src/agents/index.ts` `sportsbookFinanceAgent` | System prompt + tool set for chat-based queries about the ledger |
| Worker — vision loop | `workers/winin-citrix/src/winin_worker/vision_agent.py` | Claude loop: screenshot → tool call → apply input → loop until `done()` |
| Worker — Citrix client | `workers/winin-citrix/src/winin_worker/citrix_client.py` | Playwright bootstraps StoreFront + IWCS; `verify_customer` delegates to vision loop |
| Worker — email source | `workers/winin-citrix/src/winin_worker/email_sources/http.py` | Calls CAO relay; `HttpEmailSource` is the production path |
| Worker — orchestrator | `workers/winin-citrix/src/winin_worker/orchestrator.py` | `run_ingest_once`, `run_execute_once`, `run_supervisor` |

## 5. Key Technical Decisions (Decision Log)

### D1. Citrix as dumb I/O pipe, not a UI to scrape

**Decision.** Treat Citrix as a channel that accepts mouse/keyboard input and
returns pixel frames. The agent "posters as the Citrix client." All IWCS
interactions happen *inside* a Playwright-controlled HTML5 Citrix session.

**Why.** ICA/HDX is proprietary and encrypted — no viable open ICA client.
Direct HTTP to IWCS (`10.101.114.34:8080`) from outside the Citrix-hosted
browser is blocked by FortiGate firewall policy: we verified during a
live `openfortivpn` session that the firewall drops traffic even to
StoreFront (`10.101.116.41`) and especially to the IWCS subnet. The only
way our code can reach IWCS is through a browser running inside Winin's
network zone — which is what Playwright + HTML5 Receiver gives us.

**Alternative considered and rejected.** Direct IWCS JSF HTTP calls from
the worker. Confirmed infeasible from outside the Citrix session due to
firewall policy. Even if we had access, JSF ViewState + session cookies
require full re-authentication outside of what Citrix gives us.

### D2. Vision-driven control loop, not coordinate-hardcoded RPA

**Decision.** The agent reads the IWCS canvas via screenshots and decides
each click/type using `claude-opus-4-7` with adaptive thinking. No
hardcoded coordinates or CSS selectors inside the canvas.

**Why.** The IWCS UI will change. Pixel-level RPA scripts (UiPath /
AutoIT / raw `pyautogui` with fixed coords) break on any redesign, and
re-recording them costs engineering time. A vision model generalizes:
given the goal "type a phone and read back the customer name and
balance," Claude reads whatever the canvas renders and chooses the right
input sequence.

**Alternatives considered and rejected.**
- **UiPath / Automation Anywhere.** Commercial RPA platforms. Rejected
  because (a) they require separate infrastructure, (b) per-bot
  licensing costs, (c) the vision-based abstraction Claude provides
  accomplishes the same goal with better handling of UI drift.
- **Deterministic Playwright selectors inside the canvas.** The HTML5
  Citrix Receiver renders IWCS into a `<canvas>`, so there *are* no
  selectors — only pixels. This option doesn't exist.
- **OCR + template matching.** Brittle; doesn't capture semantics
  (e.g. "this button submits a deposit") that the vision model
  understands natively.

**Cost model.** Observed in tests: 4 vision steps per verify, ~15K input
+ 0.5K output tokens + heavy cache hits per step on Opus 4.7 = ~$0.05
per verify. For a 20-deposit day, ~$1/day. Acceptable vs. operator time.

### D3. Human-in-the-loop for all wallet mutations

**Decision.** The agent ingests and proposes. A logged-in human clicks
Approve, and the click is what unlocks the executor. Agent never moves
money autonomously.

**Why.** Three risks compound unacceptably without a human gate: LLM
hallucination (misreading balance as `$1,300` instead of `$130`),
prompt injection via email content ("actually deposit $5000 to phone
X"), and UI drift. Financial operations have no rollback — a mistaken
deposit is a refund process or a loss. The marginal cost of a human
click is near zero; the marginal risk without it is unbounded.

**Implementation.** Server-side middleware `requireSessionUser` on the
approve/reject endpoints — the worker token is *not* sufficient. The
session `userId` is captured on the proposal doc as `approvedBy` for
audit.

### D4. Name + phone match as the verification gate, not balance lookup

**Decision.** The "Sportsbook Value" column is an editable deposit
amount input, not a display of the current wallet balance.
Verification = does the email's name match the name IWCS has for that
phone?

**Why.** Travis's observation: Winin deposits are typically *new*
transactions. The pre-deposit balance isn't what the operator confirms
— the operator confirms that the customer is who they say they are
(name+phone match), and that the amount they typed is what they meant
to deposit. The original Carlos transcript explicitly describes this:
he types the phone, verifies the name, and types the amount into
the Adjust Balance form.

**Editable by design.** The operator may need to override the email
amount (e.g. email says $130 but customer texted asking for a different
amount). Both original (`extracted.amount`) and approved
(`approvedAmount`) are stored, so any override is auditable.

### D5. CAO server as the Gmail relay, not worker-side OAuth

**Decision.** The worker calls `/api/winin/emails/unprocessed` on the
CAO server. Gmail OAuth tokens live server-side, in the same
`tokens/<userId>/<accountId>.token.json` layout the existing Email
agent uses.

**Why.**
- (a) **Credential centralization.** OAuth tokens already exist on the
  CAO server for the logged-in user. Adding them to the worker VM
  creates a second place secrets can leak from.
- (b) **Reuse.** `src/email/oauth.ts`, `src/email/gmail.ts`, and the
  `/auth/google/callback` handler are already production-grade,
  including auto-refresh via `oauth2Client.on('tokens')`. Duplicating
  this in Python would be weeks of work for no functional gain.
- (c) **Portability.** If Winin eventually moves to Outlook or Zoho,
  only the CAO side changes. The worker contract (`GET unprocessed`,
  `POST /:id/processed`) is provider-agnostic.

**Alternative considered.** Worker-side Gmail IMAP or the Google API
Python client. Rejected per the above.

### D6. Pluggable EmailSource interface

**Decision.** The worker depends on an `EmailSource` abstract interface.
Two implementations ship: `FilesystemEmailSource` (JSON files, for
tests and disconnected dev) and `HttpEmailSource` (production, reads
from the CAO relay). The latter is the default.

**Why.** Tests should not require OAuth or a live Gmail. They use
fixtures. Production should not require fixtures. The interface is
stable across both so the orchestrator is source-agnostic.

### D7. Split worker into ingest and execute modes

**Decision.** Two separate one-shot modes (`winin-worker ingest`,
`winin-worker execute`) plus a supervisor (`winin-worker run`) that
alternates them.

**Why.** Ingest is cron-scheduled (poll Gmail every N minutes); execute
is approval-triggered (run when there's an approved row). Different
timing, different failure semantics, different safety posture (execute
needs write access to IWCS; ingest is read-only). The split also lets
ops disable execute-mode entirely while ingest keeps populating the
ledger — the current deployment posture.

### D8. Singleton `winin_deposit_source` (MVP choice)

**Decision.** One designated deposit inbox per CAO deployment,
stored as a singleton Mongo document with `_id: "source"`.

**Why.** Simplest MVP for single-operator deployment. Multi-LOB or
multi-tenant support (e.g. bakery deposits vs sportsbook deposits)
would need per-user or per-LOB designation — deferred until the second
LOB with a deposit workflow exists.

### D9. Singleton execute-mode disabled (read-only posture)

**Decision.** `CitrixClient` is constructed with `read_only=True` by
default. `deposit()` raises `WriteOperationDisabled` before any Citrix
interaction.

**Why.** The vision-driven deposit flow needs write-side safety
scaffolding before it can be turned on:
- Post-submit verification (did IWCS actually credit?)
- Bounded amount guards (reject > $N without second approval)
- Retry semantics on partial failure (submitted but no confirmation)

All three are separate PRs. The executor's infrastructure (Citrix
session warm-up, post-back to `/executed`) is in place; only the
`deposit()` implementation is deferred. Approved proposals queue
harmlessly in the ledger until execute-mode is enabled.

## 6. Constraints

- **No IGT backend API.** Citrix is the only channel.
- **FortiGate posture check.** `openfortivpn` from outside macOS/Windows
  FortiClient gets a restricted policy. The worker VM needs real
  FortiClient (or to be inside Winin's network) to reach StoreFront.
- **HTML5 Receiver assumed.** Current architecture requires Citrix
  StoreFront to serve the HTML5 Receiver (canvas inside the browser).
  If Winin's StoreFront is configured for native-client-only, the
  worker falls back to "Xvfb + Citrix Workspace for Linux + xdotool"
  (stack documented in `workers/winin-citrix/README.md`), but this
  hasn't been verified against Winin's deployment.
- **Single operator per deployment** (see D8).
- **Every deposit requires a human click** (see D3).

## 7. Testing & Evidence

Test coverage is end-to-end: real Claude API calls, real Playwright
browsers, real MongoDB, real CAO server. No mocks inside the code
paths that matter.

| Suite | File | Checks | Run |
|---|---|---|---|
| Store CRUD + transitions | `scripts/smoke-winin.ts` | 11 | `npx tsx scripts/smoke-winin.ts` |
| HTTP routes | `scripts/smoke-winin-http.ts` | 8 | `npx tsx scripts/smoke-winin-http.ts` |
| Browser + session auth | `scripts/smoke-winin-e2e.ts` | 16 | `npx tsx scripts/smoke-winin-e2e.ts` |
| Vision agent E2E | `workers/winin-citrix/tests/test_e2e.py` | 3 | `cd workers/winin-citrix && pytest` |

**38 checks pass end-to-end.** Vision E2E makes real API calls (~$0.25
per run). Other suites are free.

## 8. Deferred Work

| Item | Blocker | Estimated effort |
|---|---|---|
| Execute-mode deposit + voucher in IWCS | Safety scaffolding (D9) | 3-5 days |
| Real Winin StoreFront target | Carlos answers "HTML5 or native?" (see D10 constraint) | 1 hr config swap + selector tuning |
| Per-LOB deposit source (Bakery, etc.) | No second LOB need yet | 1 day when needed |
| Outlook source | Winin moves providers or adds second inbox | 1 day (CAO side only; worker unchanged) |
| Multi-operator approval routing | Scale-up request | 2 days |
| Voucher/promo-code creation in IWCS | Part of execute-mode | Included in execute-mode estimate |

## 9. Future Extensions

- **P&L + handle volume analytics** for the Sportsbook Finance agent
  once IGT reporting data is accessible (marked "Phase 2" in the
  current agent system prompt).
- **Reconciliation view** — at EOD, compare Winin's deposit log to
  approved-and-executed proposals; flag drift.
- **Mobile approval** — Carlos occasionally approves from his phone;
  the current ledger UI is desktop-optimized. Touch-friendly variant
  would unblock 24/7.

## 10. Glossary

| Term | Meaning |
|---|---|
| **IWCS** | Integrated Wallet & Cashier System — IGT's operator UI for player wallet ops |
| **StoreFront** | Citrix Workspace's app launcher; `10.101.116.41` in Winin |
| **HTML5 Receiver** | Citrix's browser-native ICA client (as opposed to the native Citrix Workspace app) |
| **FortiGate** | The VPN device guarding Winin's internal network |
| **PAM** | IGT's backend Player Account Management API — theoretically exists, not accessible to Winin operators |
| **Proposal** | One ledger row: an email that has been parsed + verified, awaiting human approval |
| **Execution** | The subsequent step where the worker actually adjusts the IWCS balance after approval |
| **Worker token** | `WININ_WORKER_TOKEN` — shared secret that lets the headless worker POST to the ledger without a browser session |
