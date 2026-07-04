# IWCS Deposit — App-Part RPA Flow Spec (DRAFT)

**Status:** DRAFT, written offline while the VPN is blocked (see `feedback_no_rapid_vpn_connect`).
Every step below is grounded in the requirements evidence — Mongo `winin_requirements`
(`steps_clean` transcript flow + `requirements_clean` acceptance criteria, from the
2026-04-22 Zoom walkthrough and the 2026-06-16 recording). Citations are `[t=<sec>]`
transcript timestamps and `req:<type>/n=<sources>`. Nothing here is invented; anything
not in evidence is marked **OPEN**.

This spec is the source-of-truth for (a) extending `deposit_subgraph.py` and
(b) the calibration targets `iwcs_calibrate.py` must capture on the next live session.
It does **not** need the VPN to write — only to *calibrate/validate*.

---

## 0. Scope: "app part" vs "access part"

- **Access part** (done / separate): VPN → StoreFront → `.ica` → `wfica` renders IWCS
  into Xvfb :99. Not covered here.
- **App part** (this spec): everything *inside* the rendered IWCS window — navigating the
  Integrated Wallet, posting the balance adjustment, and the first-time voucher match —
  driven deterministically by xdotool, reads via `rpa_clipboard`.

---

## 1. Grounded happy-path flow

Ordered by transcript timestamp. `→node` = the `deposit_subgraph.py` node that implements
it today (or **NEW** where none exists).

| # | Screen (evidence) | Action | UI target | Node | Evidence |
|---|---|---|---|---|---|
| 1 | Integrated Wallet : Customer | Click **Continue** | `Continue` | *(pre-deposit, TS graph)* | `[t=495]` |
| 2 | Integrated Wallet | Open **Wallet** menu | Wallet sub-nav | `open_wallet_dropdown` | `[t=556]` "I'll go to wallet" |
| 3 | Integrated Wallet | Click **Adjust balance** | `Adjust balance` | `click_adjust_balance` | `[t=560]` "I'll go to adjust balance" |
| 4 | Adjust balance form | Confirm form rendered | title `Adjust Balance` | `verify_form_visible` | `[t=570]` |
| 5 | Adjust balance form | Transaction **class** = `Financial adjustment` | class dropdown | `ensure_dropdowns` | `req:functional` "financial adjustments through top-ups" |
| 6 | Adjust balance form | Transaction **type** = `MFCM Top up of credit account - manual` | type dropdown | `ensure_dropdowns` | canonical (2026-04-22) |
| 7 | Adjust balance form | Type **amount** (e.g. `130`) | `Amount to be credited` | `type_amount` | `[t=685]` "the actual money amount" |
| 8 | Adjust balance form | Type **Reason** = `{Name} M/D/YYYY h:MMam Dev` | Reason field | `type_reason` | `[t=570]` operator edits date/time to email-arrival time |
| 9 | Adjust balance form | Click **Adjust account** (irreversible) | `Adjust account` | `click_adjust_account` | `[t=685]` |
| 10 | Post-submit | Read new balance + ledger ref | banner | `read_confirmation` | `[t=790+]` "that ledger was posted" |

**Reason-field format** is grounded: operator sets it to the customer name + the
**email-arrival** date/time + `Dev` marker (`[t=570]`: "Email came in at 8:31am… change
that to day 8-21"). The date is the *email* time, not now().

---

## 2. ⚠️ MISSING sub-flow — first-time deposit voucher match

The current subgraph ends at the balance adjustment. **Evidence shows a second leg** that
runs for first-time depositors and is not modelled anywhere:

Exact field labels harvested from the existing D-007 vision-goal in
`citrix_client._build_voucher_goal` (already grounded in frame 024 + transcript 101–110):

| Screen | Action | UI target (verbatim label) | Value | Evidence |
|---|---|---|---|---|
| Wallet → **Manage Promotions** → **Manage Vouchers** | Navigate | nav links / Wallet menu | — | `[t=758,802]` `req:workflow_step` "must select 'Manage vouchers'"; D-007 |
| Manage vouchers | **Confirm header** `Manage vouchers` + customer name unchanged | header | fail-closed if wrong | D-007 discriminator |
| Manage vouchers | Click **Add new** (ONCE) | `Add new` | — | `[t=910]`; D-007 |
| New voucher | **Voucher type** dropdown | `First Time Deposit Match 2026 (FTDM 2026)` | exact literal — refuse if absent | `req:business_rule` + D-007 (`test_voucher_goal`) |
| New voucher | **Original amount** field | `min(deposit, 250)` | `[t=697]` $130→$130; `[t=649]` cap $250 |
| New voucher | **Description** field | `First Time Deposit Match` (only if blank — else leave auto) | D-007 G-9 fallback |
| New voucher | **Reason** textarea (frame 024) | note = `{Name} M/D/YYYY h:MMam Dev` (audit) | D-007 G-2 |
| New voucher | **Expiry date** | leave **BLANK** — auto | `req:business_rule` "expire automatically without manual input" |
| New voucher | Click **Save** (ONCE) | `Save` | — | D-007 step 8 |

**Submit is `Save`, amount field is `Original amount`** (not "Adjust account" / "Amount to be
credited" — those are the deposit leg). **Runs AFTER the deposit posts**, decoupled: a voucher
failure must NOT roll back a posted deposit (`VoucherOutcome` is separate from `DepositOutcome`).

**Business rule — FIRST DEPOSIT ONLY (proven from transcript):**
- `[t=649]` "it could be their **first deposit** and we **match** them up to **$250**."
- `[t=671]` "Because the **first time bonus** anyways."
- `[t=673]` "I mean, **it's only the first time**." ← decisive
- `[t=696]` "We'd add a new… **first time deposit match**" · `[t=713]` "you just put first deposit match"
- `req:business_rule` "The first-time bonus is only applicable once."

→ The voucher leg is **gated on a first-deposit check** (customer has no prior deposit in
our ledger). Gating is orchestration, not clicks. **OPEN QUESTION #1 RESOLVED: first-time only.**

**Match amount + cap (grounded):** voucher amount = deposit amount, **capped at $250**
(`[t=649]` "match them up to $250"; `[t=697]` $130 deposit → $130 voucher, under cap). So
`voucher_amount = min(deposit_amount, 250)`. *Refinement OPEN:* confirm on a live form whether
a >$250 deposit yields a $250 voucher (cap) or is handled differently.

**Draft plan:** a sibling `voucher_subgraph.py` (mirror of deposit's node style:
navigate → verify_form → set type → type amount → submit → read confirmation), invoked by
the deposit orchestrator only when `is_first_deposit(customer)` is true. Same
fail-closed / single-submit / rpa_clipboard discipline.

---

## 3. Grounded guardrails (idempotency / audit) — these are HARD gates

Strongly sourced; these belong to the orchestrator around the RPA, and several already
exist as the TS-side ledger + `strict_zero_check`:

- **No duplicate same-amount same-day deposit** — `[t=808,816]` "did this person make a
  deposit today for this amount? If yes, it won't do it." → pre-flight ledger check; if hit,
  **do not** drive the RPA at all.
- **Double-post detection** — `req:functional/n=3` same-second double post; `[t=856,873]`
  time-gap heuristic ("more than a couple hours apart → probably a legit second post").
- **Rollback if already posted** — `[t=896,1124]` "this has already been posted, rolling it
  back." → post-condition reconcile; roll back on detected duplicate.
- **Local ledger + non-repudiation** — `req:business_rule/n=9` build local ledger;
  `req:business_rule/n=5` "proves non-repudiation through ledger entries"; `[t=920]` record
  user + session + timestamp of every post. → every RPA run writes an audit ledger row
  (who/what/when/why) regardless of outcome.
- **No optimistic/forceful mutation** — `req:business_rule/n=7` "without double posting,
  overwriting, deleting" → the existing conservative posture (abort rather than pick a
  "similar" dropdown value) is correct; keep it.

---

## 4. Calibration targets (the ONLY things that need a live session)

`iwcs_calibrate.py` must capture, on the next single VPN session, click points **and**
`*_region` select-rects (for `rpa_clipboard` reads) for:

**Deposit leg (exists, coords are `(0,0)` placeholders today):**
- [ ] `wallet_tab`, `adjust_balance_item`
- [ ] `transaction_class_dropdown`, `transaction_type_dropdown`
- [ ] `amount_input`, `reason_input`, `external_ref_input`, `adjust_account_button`
- [ ] regions: `balance_banner_region`, `page_title_region`, `submit_button_region`,
      `confirmation_region`, `ledger_ref_region`

**Voucher leg (NEW — no coords yet):**
- [ ] `manage_vouchers_item`, `add_new_voucher_button`
- [ ] `voucher_type_dropdown`, `voucher_amount_input`, `voucher_first_deposit_toggle`,
      `voucher_submit_button`
- [ ] regions: `voucher_form_title_region`, `voucher_confirmation_region`

Frame OCR from the recordings is too noisy (Citrix Viewer chrome) to lift pixel coords —
confirmed by inspecting `frame_states`. Calibration must be a live capture, not derived
from the recordings.

---

## 5. OPEN QUESTIONS (need live session or Carlos)

1. ~~Is the voucher leg on every deposit or only first-time?~~ **RESOLVED: first-time only**
   (`[t=673]` "it's only the first time"). Remaining sub-question: the *trigger signal* — do
   we gate on our own ledger ("no prior deposit for this customer") or is there a first-deposit
   flag in IWCS to read? Assume ledger-gated until a live session confirms. **OPEN (trigger).**
2. Exact **Reason** string format / capitalisation and whether `Dev` marker stays in prod.
3. Whether Transaction class/type are **pre-set** on the Adjust Balance form (subgraph
   assumes yes and refuses to change them) or must be selected. Confirm on live form.
4. Voucher **expiry** truly auto (evidence says yes) — verify no required field blocks submit.
5. Post-submit **ledger ref** format: `JO-NNNNN` vs numeric Transaction ID — both seen; which
   is the canonical audit key?

---

## 6. Next actions

- **Offline (now):** review this spec; if the voucher leg is confirmed in-scope, draft
  `voucher_subgraph.py` + tests against a FakeDriver (same pattern as
  `test_storefront_rpa.py`) — no VPN needed.
- **On next single VPN session (explicit go-ahead only):** run `iwcs_calibrate.py` to fill
  every checkbox in §4, then a single observe-mode deposit to validate §1 end-to-end.
