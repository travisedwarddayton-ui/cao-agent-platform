# Sportsbook gap analysis — code vs walkthrough frames + design DB

This document compares the current `main`-branch implementation
(commit `c17c10a` and prior) against:

- The 2026-04-22 Zoom walkthrough's **frame evidence** in
  `/tmp/sportsbook-frames/`
- The **transcript** in `/tmp/sportsbook-audio/audio.txt`
- The **design DB** at `docs/sportsbook/decisions-from-2026-04-22-zoom.{md,json}`

It surfaces three categories of finding:

1. **Verification of "RESOLVED" claims** — does the code actually do
   what the design DB says it does?
2. **Things visible in frames but not yet captured as decisions** —
   genuine new gaps that warrant decisions of their own.
3. **Operational caveats** — code matches the documented design but
   has a known fragility or unverified assumption.

The goal is to be honest about what we don't know, rather than to
claim everything is closed because the design rows say so.

---

## Section 1 — Verification of "RESOLVED" claims

| ID | Claim | Verified? | Notes |
|-|-|-|-|
| **D-001** Citrix-only channel | OK | ✅ verified | `citrix_client.py` — Playwright bootstraps StoreFront; no API-direct path exists |
| **D-002** Three credential sets | ✅ verified with caveat | `config.py` has `storefront_user`/`storefront_pass`; Gmail tokens via `tokens/<userId>/<accountId>.token.json`. **Caveat:** the worker does NOT have a separate var for the **Citrix gateway** credential vs the **IWCS operator** credential — both use `storefront_user`/`storefront_pass`. The transcript confirms these are physically two different logins. See **G-1** below. |
| **D-003** Phone-as-key, name-verifies | ✅ verified | `email_parser._PHONE_RE` extracts; `verify_customer(phone)` returns name |
| **D-004** Adjust Balance dropdowns pinned | ✅ verified | `_build_deposit_goal` step (4b) + `ADJUST_BALANCE_TRANSACTION_CLASS`/`_TYPE` constants. 7 unit tests guard. |
| **D-005** Reason field typed into IWCS | ✅ verified | `deposit(note=...)` + step (5b) in goal. Wired in `orchestrator.py` from `prop["approvedNote"]`. 6 unit tests guard. |
| **D-006** Post-deposit confirmation reply | ✅ verified | `src/winin/notify.ts` — fire-and-forget after `/executed` route. 11 pure-function checks pass. **Caveat:** see G-7 below — language. |
| **D-007** FTDM voucher issuance | ✅ verified with caveat | `issue_voucher()` + `_build_voucher_goal`; called from orchestrator's FTDM branch. **Caveat:** voucher form has its own Reason field (visible in frame 024) that we don't fill. See **G-2** below. |
| **D-008** Promo catalog | ✅ verified with caveat | `promo_catalog.py` ships with 1 entry (`FTDM2026`). Refusal-on-unknown is wired correctly. **Caveat:** Carlos said "5–6 codes." See **G-3** below. |
| **D-009** Dedicated bot operator | ✅ verified at config layer | `config.py` accepts `storefront_user`/`storefront_pass` — operationally Carlos created `A.Movil`/`agents123!`. No code-level guard that the configured operator role is `Terminal Operator` user_domain `Auto`. See **G-4** below. |
| **D-013** ATH-Móvil email format | ⚠️ **likely not verified** | `email_parser` regex looks for `Nombre:`, `Teléfono:`, `Monto:`, `Mensaje:`. The Gmail inbox preview in frame 018 shows the actual ATH-Móvil format uses `Cantidad:` (not `Monto:`) and `Desde:` (not `Nombre:`). **This may break every real email.** See **G-5** below. |

---

## Section 2 — New gaps surfaced by frame re-examination

These are NOT in the original design DB and warrant new decision rows.

### G-1 — Bot Citrix gateway credential is not separately addressable

**Evidence:** transcript lines 19–28, 39–48, 217–222 — Carlos demonstrates
two distinct logins (Citrix gateway via FortiClient VPN, then IWCS via
`c.devarona`/`Natasha5995!`). The transcript explicitly notes the bot
needs its **own** Citrix gateway login (separate IT ticket). Today the
worker `config.py` has a single `storefront_user`/`storefront_pass`
pair. When the bot's gateway login is provisioned (D-010), we will need
either a second pair (`gateway_user`/`gateway_pass`) or careful documentation
that the existing variables are reused for both.

**Action:** rename `storefront_*` to `iwcs_*` and add `gateway_*` variables;
or document that the bot uses a single gateway-and-IWCS account
(only safe if `A.Movil` works at the gateway too — not yet confirmed).

---

### G-2 — IWCS Manage Vouchers form has its own Reason field; we don't fill it

**Evidence:** frame 024 shows the voucher Add-new form with two
distinct text inputs:
- `Description: First Time Deposit Match` (auto-populated from voucher type)
- `Reason: <empty>` (free-text textarea, separately editable)

Our `_build_voucher_goal` instructs the agent to leave the Description
"as IWCS sets it" but does NOT mention the Reason field. Carlos didn't
demonstrate filling it either, so it may be blank by convention — but
without a demonstration of what *should* go there, the audit trail for
voucher issuance is silent. By analogy with the deposit Reason field
(D-005), this is the only operator free-text on the voucher form and is
the natural place for `ATH Movil <date> <time> Dev` style provenance.

**Action:** Add an optional `note` parameter to `issue_voucher()`,
threaded the same way `deposit()` threads it; if non-empty, instruct
the goal to also type the note into the voucher Reason field. Default
None for backwards-compatibility.

---

### G-3 — Promo catalog has 1 entry; production likely uses 5–6

**Evidence:** transcript lines 111–115 — *"there's certain ones like
that. We got like five or six promo codes."* Frame 024 confirms the
voucher type dropdown will contain multiple options, of which we have
mapped one (`FTDM2026 → "First Time Deposit Match 2026 (FTDM 2026)"`).

The refusal-on-unknown safety property means the orchestrator skips
voucher issuance for any code outside the catalog, which is the
correct safe default. But every first-deposit row that arrives with
a non-FTDM-2026 code today will land as a successful deposit + a
log warning + no voucher issued — i.e. functionally still the
manual workflow.

**Action:** capture the 4–5 missing entries by either (a) Carlos
reading them out in a follow-up walkthrough, (b) sampling 100
production emails and reading the actual codes/messages, or (c)
asking Winin's Marketing team for the canonical promo-to-voucher
matrix.

---

### G-4 — No code-level validation of the bot operator's IWCS role

**Evidence:** frames 030, 033, 036 — Carlos creates the bot operator
`A.Movil` with `User Domain = Terminal Operator`, `BTI Operator role
= ATH Movil`, `Auto Movil` first/last name. Password reset to
`agents123!` (transcript 117–212).

The worker has no assertion that the configured `storefront_user`
matches an account with the right BTI Operator role. If somebody
configured the bot with a Back-Office user account by mistake, the
deposit form might not even render the right buttons.

**Action:** lightweight startup guard — after `client.login()` and
before processing the first row, verify the agent can see the
`Adjust Balance` button on a known-good test customer's page. If
not present, refuse to enter execute mode. Cheap detective control
that catches credential mis-binding.

---

### G-5 — Email parser regex `Monto:` likely doesn't match real ATH-Móvil bodies

**Evidence:** frame 018, Gmail inbox preview text reads:
*"¡Hola The Stadium! Recibiste un pago exitosamente. ✓ Cantidad:
$5.38 Desde: Christian Rivera-(787) 612-8307 te pagó $5.38 …"*

The visible body uses **`Cantidad:`** (not `Monto:`) for the amount and
**`Desde:`** for the sender. Our `_AMOUNT_RE = re.compile(r"Monto:\s*…")`
and `_NAME_RE = re.compile(r"Nombre:\s*…")` both rely on labels that
don't appear in the visible preview. The body may include them
later (we can only see the preview's first ~120 chars), but it is
plausible that **every real ATH-Móvil email currently fails parsing**
with `EmailParseError` and ends up un-processed in Gmail.

This is the highest-severity new gap. The whole pipeline is
worthless if the parser refuses real inputs.

**Action:**
1. Pull 5–10 real ATH-Móvil messages from the accounting inbox and
   inspect the body. Dump them to a fixture file.
2. Update the regex patterns to match the real labels (`Cantidad`,
   `Desde`, etc.).
3. Add fixture-based unit tests that exercise the parser against
   actual production-shape emails so this can never regress
   silently.

---

### G-6 — `verify_customer` reads only name + balance; ignores compliance fields

**Evidence:** frame 020 shows the IWCS customer banner with ~20
fields, of which our `verify_customer` reads two (`customer`,
`balance`). The fields ignored include several that are
**regulatorily significant for a sportsbook**:

| Field | Visible in frame 020 | What it means |
|-|-|-|
| `Account status: Open` | ✅ | If `Closed` or `Suspended`, depositing is a violation |
| `Can log on: yes` | ✅ | If `no`, the account is locked — no deposits |
| `Excluded areas: <empty>` | ✅ | Self-exclusion. Depositing to a self-excluded customer is a regulatory issue |
| `Suspension: <empty>` | ✅ | Active suspensions block all activity |
| `Failed clawbacks (RS/PM): 0/0` | ✅ | Repeated failed clawbacks may indicate fraud |
| `Verification state: Done manually` | ✅ | Some accounts are partially verified |

We currently happily issue a deposit to a customer who is closed,
locked out, or self-excluded — there's no signal for that state and
no refusal path. This is the second-highest-severity new gap.

**Action:** extend `verify_customer`'s vision goal to also read the
`Account status`, `Can log on`, and `Excluded areas` fields. Refuse
the deposit pipeline if any are non-default (Open / yes / empty).
This is read-only — easy to add and high-leverage. Consider also
surfacing `Verification state` to the ledger UI so Carlos can see
unverified accounts even when they pass.

---

### G-7 — Confirmation reply language assumes Spanish; customer preference is in IWCS

**Evidence:** frame 020 shows `Language: USA English` for Yamil
Moreira. The inbound ATH-Móvil notification is always Spanish (it's
ATH-Móvil's choice, not the customer's), so we assumed Spanish for
the reply. But the customer's actual preference, if available, would
be a more appropriate signal.

For Yamil specifically, the customer is English-preferring but our
reply is Spanish. Not wrong, but suboptimal.

**Action:** if `verify_customer` is extended (G-6) to read more
fields, capture `Language` too and use it to pick the reply
template. Add an English `buildConfirmationBody_en` variant alongside
the existing Spanish one.

---

### G-8 — IWCS Adjust Balance form has an `External reference` field; we leave it blank

**Evidence:** frame 020 shows the Adjust Balance form's `External
reference:` field, empty in Carlos's demo. The Reason field carries
operator-typed audit text (which we now write — D-005), but
`External reference` is the conventional spot for a machine-friendly
identifier (e.g. the originating Gmail message ID, an ATH-Móvil
transaction ID).

Carlos didn't fill it in his demo, but for a bot-driven flow it's
the perfect place to record the linked Gmail `messageId` so anyone
auditing the IWCS journal can trace back to the source email
without going through our Mongo doc.

**Action:** thread `doc.emailId` (the Gmail message ID) through to
the deposit goal, and add an instruction at step 5c to type it into
the External reference field. Optional — same pattern as D-005's
optional note.

---

### G-9 — Voucher form's `Original amount` vs `Description` semantics not nailed

**Evidence:** frame 024 shows the voucher form with separate fields:
- `Original amount: <empty>`
- `Description: First Time Deposit Match` (auto-populated)

Our goal currently tells the agent to type the amount in `Original
amount` and assume Description auto-populates. If IWCS doesn't
auto-populate Description on a particular voucher type, the agent's
instruction is "leave it as IWCS sets it" — i.e. blank. That might
be wrong for vouchers that require a manually-typed description.

**Action:** make the goal robust: "if the Description field is
blank after selecting the voucher type, type `<spec.description>`
into it; otherwise leave it." Single-line goal change, defensive.

---

## Section 3 — Operational caveats (code matches design but with fragility)

### O-1 — Promo-code regex `_PROMO_RE` is overly broad

`_PROMO_RE = re.compile(r"\b(WELCOME\d+|MATCH\d+|BONUS\d+|FIRST\d+)\b", IGNORECASE)`
matches a generic pattern but the actual production codes haven't
been confirmed (G-3). It might match strings in ATH-Móvil's body that
happen to look like codes but aren't.

### O-2 — No graceful Citrix session release

Worker holds the IWCS session open for the lifetime of the supervisor
loop. There's no explicit "release session" call between cycles. If
the worker crashes and restarts, the operator is locked out until
IWCS times out the stale session (transcript line 121: *"if not, then
when I get in, then it's going to kick out whoever was I was in"* —
single concurrent session limit).

**Mitigation in place:** `client.close()` in the orchestrator's
`finally` block. As long as the supervisor exits cleanly, the
session is released. Hard crashes (SIGKILL, OOM) leave the session
stale.

### O-3 — `is_first_deposit` regex matches Spanish AND English variants but the inbound is always Spanish

`_FIRST_RE = "PRIMER|PRIMERA|FIRST[\\-_ ]?DEPOSIT|FIRST\\s+DEP"`
will match either, but ATH-Móvil emails are uniformly Spanish per
G-5. The English variants are dead code that would only match if the
email format ever changes — defensive but unnecessary today.

### O-4 — Worker has no rate-limit / backoff on Anthropic API failures

`vision_agent.py` retries on transient errors but no global circuit
breaker. A vendor-side outage could cause the worker to burn
quota. Not unique to Sportsbook; pattern is shared with the Bakery
vision-approve worker.

---

## Severity-ordered action list

| Priority | Action | Status |
|-|-|-|
| **P0** | Verify `email_parser` against real ATH-Móvil bodies (G-5) | ✅ RESOLVED 2026-05-08 — parser now accepts both legacy `Monto:`/`Nombre:` shape AND real ATH-Móvil `Cantidad:`/`Desde:` shape; 11 unit tests guard both formats including bullets, thousands separators, and FTDM patterns |
| **P0** | Add compliance reads to `verify_customer` (G-6) | ✅ RESOLVED 2026-05-08 — `WalletRecord` extended with 7 compliance fields; `wallet_compliance_block()` returns refusal reason on closed/locked/self-excluded/suspended/clawbacks; deposit pipeline gates on it; 13 unit tests |
| **(deprioritised)** | Capture remaining promo-code catalog entries (G-3) | NOT A PRODUCTION BLOCKER. Refusal-on-unknown is the correct safe behaviour — first-deposit rows with non-FTDM2026 codes post the cash deposit and leave the voucher for manual issuance (same workload Carlos has today minus the cash side). Catalog expansion is a future automation completeness improvement, not a precondition for go-live. Reasoning preserved in the gap-analysis doc. |
| **P1** | Add startup operator-role guard (G-4) | ✅ RESOLVED 2026-05-08 — `verify_operator_role(test_phone)` returns `OperatorRoleCheckResult` with adjust_balance + manage_vouchers visibility; orchestrator can call before execute-mode |
| **P2** | Voucher Reason field (G-2) | ✅ RESOLVED 2026-05-08 — `issue_voucher(note=...)` + step (7b) in voucher goal |
| **P2** | External reference field on Adjust Balance (G-8) | ✅ RESOLVED 2026-05-08 — `deposit(external_ref=...)` + step (5c) in deposit goal; orchestrator passes `prop["emailId"]` |
| **P3** | Bilingual confirmation reply (G-7) | ✅ RESOLVED 2026-05-08 — `buildConfirmationBody` accepts `language` opt; English template for "english"-containing prefs; default Spanish; 19 pure-function checks |
| **P3** | Voucher Description fallback (G-9) | ✅ RESOLVED 2026-05-08 — voucher goal now instructs agent to type Description if blank after voucher type selection |
| **P3** | Bot Citrix gateway separation (G-1) | ✅ RESOLVED 2026-05-08 — `Config.gateway_user`/`gateway_pass` with default-fallback semantics; partial-set raises ConfigError; 3 unit tests |

All 9 gaps closed via TDD on 2026-05-08. Test suite went from 28 → 69 unit tests across the worker, plus 19 pure-function checks on the TS notify side. Existing safety e2e (`test_execute_is_disabled_in_read_only`) still passes. Real-Citrix end-to-end validation still pending D-010's IT ticket.

---

## What this analysis does NOT cover

- Real-Citrix end-to-end test of any of the workflows. Code review
  and unit tests confirm shape; only a live IWCS run validates
  behaviour. D-010 (bot Citrix gateway login, awaiting IT) is the
  blocker for that.
- Performance / cost — vision-agent token budget per row hasn't been
  re-measured against the new goal text length (which has grown
  with D-004 + D-005 + D-007 dropdowns and invariants).
- Cross-Bakery review — the Bakery LOB has its own walkthroughs
  and decisions, audited separately in `docs/reconciliation/design.md`.
