# Sportsbook design decisions — extracted from 2026-04-22 Zoom (Carlos walkthrough)

This document is the decision database extracted from a 2026-04-22 Zoom call
between Travis Dayton and Carlos de Varona, in which Carlos walked through
the manual Winin deposit-reconciliation workflow on a live Citrix session.

It serves two purposes:

1. **Capture** — preserves what Carlos showed and said as the canonical
   workflow specification, with timestamps and screen evidence so the
   source-of-truth for "how Winin really works" is durable beyond memory.
2. **Contrast** — for every decision surfaced, records whether the current
   `src/winin/`, `workers/winin-citrix/`, and `src/agents/index.ts`
   implementation matches, partially matches, or has not yet covered it.

## Source

| Asset | Location |
|-|-|
| Source recording | `~/Documents/Zoom/2026-04-22 15.19.31 Travis Dayton's Zoom Meeting/video1909740474.mp4` |
| Duration | 18:28 |
| Audio extract | `/tmp/sportsbook-audio/audio.wav` (mono 16 kHz) |
| Transcript (whisper base.en) | `/tmp/sportsbook-audio/audio.txt` (233 lines) and `audio.srt` / `audio.vtt` for timestamps |
| Visual frames | `/tmp/sportsbook-frames/frame_001.jpg` … `frame_037.jpg` (1 every 30 s) |

Reproduction:
```sh
ffmpeg -i "<video>" -vn -ac 1 -ar 16000 -c:a pcm_s16le /tmp/sportsbook-audio/audio.wav
ffmpeg -i "<video>" -vf "fps=1/30,scale=1280:-1" -q:v 5 /tmp/sportsbook-frames/frame_%03d.jpg
whisper /tmp/sportsbook-audio/audio.wav --model base.en --output_format all --language en
```

## Workflow as captured (canonical)

Carlos demonstrated end-to-end:

| # | Step | Transcript line | Frame |
|-|-|-|-|
| 1 | Connect to Citrix Gateway via FortiClient VPN | 19–28 | 003–006 |
| 2 | Citrix StoreFront → published apps tile (PR-ST-Dispatcher / PR-ST-CDU3 / PR-ST-IWCS / PR-ST-KIOSK / PR-ST-Prism) | 30–34 | 009 |
| 3 | First credential: `c.devarona` / `CoryTori5995` (Citrix gateway) | 39–40 | 015 |
| 4 | IWCS credential: `c.devarona` / `Natasha5995!` | 45–48 | (Citrix-internal) |
| 5 | Gmail credential for accounting inbox: `accounting@wininpr.com` / `Accounting1181!!!` | 53–60 | 015 |
| 6 | Open unread email in `accounting@wininpr` Gmail (sender = ATH Móvil) | 63–65 | 018 |
| 7 | Copy customer **phone** from email body (canonical lookup key) | 65–66 | 018 |
| 8 | Switch to Integrated Wallet (IWCS) → Search by phone | 66–69 | 020 |
| 9 | **Visually verify customer name** matches what the email says | 67–69 | 020 |
| 10 | Wallet → Adjust Balance → `Financial adjustment` (Transaction class) | 71–72 | 020 |
| 11 | Transaction type: `MFCM Top up of credit account - manual` | 72 | 020 |
| 12 | Type the amount in `Amount to be credited` field (e.g. `130.00`) | 73 | 020 |
| 13 | **Type the Reason** as `{CustomerName} M/D/YYYY h:MMam Dev` (e.g. `ATH Movil 4/22/2026 821am Dev`) | 74–80 | 021 |
| 14 | Click `Adjust account` button | 81 | 021 |
| 15 | Reply to the original email confirming the deposit was done | 82–86 | (off-screen) |
| 16 | **First-Time Deposit Match caveat** — if the email message contains a promo code, this is the customer's first deposit and it qualifies for a match up to $250 | 88–95 | (described, not demoed) |
| 17 | For matched first deposits: Manage Promotions → Manage Vouchers → Add new → `First Time Deposit Match (FTDM 2026)` → enter amount | 101–110 | 024 |
| 18 | Note: ~5–6 promo codes total; agent must recognise the code from the email message | 111–115 | (described) |
| 19 | Carlos creates a dedicated bot operator `A.Movil` (BTI Operator ATH Movil), resets password to `agents123!` so the bot has its own login (otherwise it kicks Carlos out — single concurrent session limit per user) | 117–212 | 030, 033, 036 |
| 20 | Carlos still needs to call IT for a separate **Citrix gateway** login for the bot — for now Travis uses Carlos's | 217–222 | (off-screen) |

## Decision database

Each row is one design point surfaced from the meeting. `Status` reflects the
current `main` branch as of 2026-05-08:

- **OK** — implemented and aligned with what Carlos demonstrated.
- **PARTIAL** — implemented but with a behavioural gap vs the demo.
- **GAP** — surfaced in the meeting but not yet in code.
- **POLICY** — not a code item; constraint or context the code must respect.

| ID | Title | Status | Implementation | Notes / contrast |
|-|-|-|-|-|
| D-001 | Citrix is the only access channel; route everything through it | OK | `workers/winin-citrix/src/winin_worker/citrix_client.py` | Already established as `D1` in `docs/winin.md`; transcript reconfirms — "I should have been disconnected" then has to relog. |
| D-002 | Three distinct credential sets: Citrix gateway, IWCS, Gmail accounting inbox | OK | `workers/.../config.py` (storefront_user/pass), `tokens/<userId>/<accountId>.token.json` (Gmail OAuth) | All three captured. Note Citrix gateway and IWCS happen to share `c.devarona` username today but have **different passwords** — config must keep them as separate variables. |
| D-003 | Phone is the canonical lookup key — name is the verification | OK | `email_parser.py` extracts `phone`; `citrix_client.verify_customer(phone)` returns name | Matches transcript line 65–69 ("I'll grab the phone number, which is the easiest way") and `D4` in `docs/winin.md`. |
| D-004 | Adjust Balance form: `Financial adjustment` / `MFCM Top up of credit account - manual` are the fixed dropdowns | **RESOLVED (this commit, 2026-05-08)** | `_build_deposit_goal` step (4b) instructs the agent to verify both dropdowns and pick the matching options if they don't already match. Constants live as class attributes `ADJUST_BALANCE_TRANSACTION_CLASS` / `ADJUST_BALANCE_TRANSACTION_TYPE`. End-of-prompt invariant restates the requirement so the agent doesn't drift mid-flow. Refusal-on-missing-option is the safety property: if neither dropdown contains the expected literal, agent calls `done(submitted=false)` rather than picking a similar option. 7 new unit tests guard the dropdown clauses on both note-set and note-empty branches. |
| D-005 | Reason field must contain `{CustomerName} M/D/YYYY h:MMam Dev` | **RESOLVED (a73cbdf, 2026-05-08)** | `CitrixClient.deposit(note=...)` + `_build_deposit_goal` now type the note into Reason field (5b) when set | Frame 021 shows the literal string `ATH Movil 4/22/2026 821am Dev` typed in the Reason field. Worker reads `approvedNote` from the proposal, threads through to vision-agent goal. 6 unit tests guard the goal text on both branches (note set / not set). Real-Citrix end-to-end validation pending bot's IWCS gateway login (D-010). |
| D-006 | Email reply confirming deposit done — sent back to the original sender after submit | **RESOLVED (this commit, 2026-05-08)** | `src/winin/notify.ts` — `sendDepositConfirmation` + `buildConfirmationBody`. Wired into `/api/winin/deposits/:id/executed` as fire-and-forget after the doc transitions to `executed`. Reply is templated Spanish (matches inbound ATH-Móvil style) with customer name, deposit amount, voucher (if any), and txId. Failure is recorded on the doc (`confirmationEmail.error`) without rolling back the deposit. Manual retry endpoint `/api/winin/deposits/:id/resend-confirmation` for operators. 11 pure-function checks pass via `scripts/smoke-winin-confirmation.ts`. |
| D-007 | First-Time-Deposit Match (FTDM) is a second R365-side action triggered by promo codes in the email message | **RESOLVED (this commit, 2026-05-08)** | `CitrixClient.issue_voucher()` + `_build_voucher_goal` drive Manage Vouchers → Add new → select voucher type → enter amount → save. Orchestrator calls it after successful deposit when `is_first_deposit=True` and the promo code is in the catalog. Voucher fault is isolated from deposit (a failed voucher does not roll back the deposit; ledger error is prefixed `[voucher]` so the operator can spot rows that need manual issuance). 7 unit tests guard the voucher goal text. |
| D-008 | Promo-code catalog is finite (~5–6 codes); agent must recognise from email and pick the matching voucher type | **RESOLVED (this commit, 2026-05-08)** | `winin_worker/promo_catalog.py` exports `WININ_PROMO_CATALOG`, `lookup_voucher`, `voucher_amount_for`. Single source-of-truth Python dict; case-insensitive lookup; refuse-on-unknown is the safety property — orchestrator skips voucher issuance and surfaces a clear log when an email code is not in the catalog. Seeded with FTDM 2026 → "First Time Deposit Match 2026 (FTDM 2026)", $250 cap. 8 unit tests guard the catalog. |
| D-009 | Bot needs its own dedicated IWCS operator (`A.Movil` / `agents123!`) — same login can't be shared with a human (single concurrent session) | OK | `workers/.../config.py` `storefront_user` / `storefront_pass` are config-driven; meeting confirms the operator was created with operator role `Terminal Operator` on user domain `Auto` | Frame 036 confirms operator created with first/last `Auto Movil` and password reset done. Update `docs/winin.md` D-decisions to add this operator-isolation principle explicitly. |
| D-010 | Bot still needs its own Citrix gateway login; Carlos needs to call IT to provision | POLICY | Pending IT ticket as of recording date | Until then the bot uses Carlos's gateway credentials. Document so this isn't lost. **Action:** open IT request; track in worker `config.py` with explicit comment that swap-day requires both gateway-cred + IWCS-cred swap. |
| D-011 | Carlos's environment is bandwidth-constrained ("plot has slowed down my computer big time") and he is upgrading to a 32 GB machine | POLICY | n/a | Not actionable for code, but explains why some Citrix interactions can be slow. The vision agent's MAX_STEPS / per-step timeout should not be tightened on the assumption of a fast network. |
| D-012 | IWCS is "very old / very antiquated" (operator confirmed) — UI drift across Citrix sessions is plausible long-term | POLICY | Vision-agent loop already covers this (`D2` in `docs/winin.md`) | The decision to use vision-driven control rather than coordinate-hardcoded RPA is reaffirmed by Carlos's own framing. |
| D-013 | Email source mailbox is `accounting@wininpr.com` (Gmail), Spanish-language ATH Móvil notifications, body fields `Nombre:`, `Teléfono:`, `Monto:`, `Mensaje:` | OK | `email_parser.py` `_NAME_RE`, `_PHONE_RE`, `_AMOUNT_RE`, `_MSG_RE` (case-insensitive) | Confirmed by frame 018 (Gmail inbox shows "ATH Móvil … te pagó $X.XX"). Implementation matches. |
| D-014 | Travis status update (in-meeting): consolidated email view, recon 99% done, analytics dashboard complete pending feedback | POLICY | n/a (status, not architecture) | Recorded so we know where the project was in the user's mind on 2026-04-22. |

## Gaps summary (priority order)

1. **Reason text not pasted into IWCS** (D-005). The store, the schema, and
   the operator-facing UI already capture the note. The worker needs to take
   it through to the vision-agent goal so the IWCS Reason field is populated.
   Without this, every bot-driven deposit is missing the only audit free-text
   the system keeps.

2. **No email reply after deposit** (D-006). Customer expects confirmation —
   Carlos sends it by hand today. Automation step missing.

3. **FTDM voucher issuance not implemented** (D-007, D-008). Today the bot
   would deposit the cash but not issue the matching voucher, so first-time
   customers would receive *less* than they would have with manual
   processing. This is functionally a regression vs Carlos's manual workflow
   for first-deposit emails — must be addressed before fully replacing
   manual review on FTDM-eligible rows.

4. **Adjust Balance dropdowns not pinned** (D-004). Likely benign today
   because IWCS defaults to the right values, but a one-line addition to the
   vision-agent goal removes the assumption.

5. **Bot Citrix gateway credential** (D-010). Operational, awaiting IT.

## What the meeting reaffirms (no change needed)

- D-001, D-003, D-009, D-012, D-013 — the existing decisions in
  `docs/winin.md` line up with what Carlos demonstrated.
- Phone-first verification, vision-agent control loop, and human-in-the-loop
  approval gate (already documented as `D1`–`D4` of the existing decision
  log) all remain correct.

## How to keep this document accurate

This file is the immutable decision record from the 2026-04-22 walkthrough.
When a gap is closed, do not rewrite the row — add a `Resolved` column or a
follow-up note with the commit SHA. Future walkthroughs (a new Carlos demo,
a new IWCS UI version) get their own dated decision file, not edits to this
one. The aggregate of these files is the durable spec for what Winin
operations actually look like.
