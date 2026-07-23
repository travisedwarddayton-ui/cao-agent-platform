# Winin deposit reconciliation — root-cause analysis & remediation plan
**2026-07-22 · for review**

Synthesis of a deep code audit (ingest, IWCS scrape, execute/reconcile/idempotency) against the live behaviour observed during the 2026-07-22 test window. Every claim is traceable to `file:line` in `/mnt/projects/dev/cao-agent-platform`.

---

## 0. The one root cause everything traces back to

> **There is no unique, machine-reliable identifier that ties an ATH-Móvil deposit to its specific IWCS credit. Every downstream decision — "is this a duplicate?", "was this executed?", "is this the same as a manual credit?" — is therefore an *inference* over `(phone + amount + time)` read from an *unreliable OCR scrape*.**

That single missing link produces both failure directions we saw:

- **False "executed"** — a deposit is marked done that the bot never posted (Adbiel, Luis, Brian). Inference said "a same-amount credit exists nearby" → wrong.
- **Stuck "pending"** — a deposit never gets verified/posted at all (Julio, Antonio, Edwin, +6). The one verification attempt failed and nothing retries it.

The system was built to *compensate* for the missing link with heuristics. The heuristics are the errors.

---

## 1. Gap inventory (what's actually wrong)

### 1a. Data gaps (deposits) — from the live window
- **4 correctly executed** (journal-confirmed, operator-verified): Juan $50 (j97255), Ivan $23.12 (j97258), Manuel $20 (j97263), Hector $10 (j97261).
- **3 falsely marked executed, now reverted** (bot never posted them): Adbiel $2, Luis $1, Brian $5.
- **9 stuck pending** ($220.62 total owed incl. the 3 above): Adbiel, Luis, Brian (approved) + Julio $10, Anthony $20, Victor $18, Luis Arturo $40, Edgar $51.62, Marcis $50, Antonio ($10 & $8), Edwin $5.

### 1b. System gaps (the mechanisms)
| # | Gap | Consequence |
|---|-----|-------------|
| G1 | Reconcile **soft-match** auto-flips proposals to `executed` on `phone + amount + ±2h`, with no transaction-class/direction, no `reconciled=clean` filter, no confidence gate — and it can flip **`pending` rows that the safety gates deliberately held**, bypassing the whole graph. | The primary source of false "executed" (esp. for active bettors + manual Carlos credits). |
| G2 | Graph happy-path **trusts a scraped journal `ledgerRef` and skips the independent balance-delta check** (`balanceDriftCheck` + `writeCustomerAudit` both short-circuit on a ref). | A mis-OCR'd journal id → `executed` with **no** money-movement confirmation. |
| G3 | **Idempotency key is not stable across ATH resends.** It's derived from `transaction_ref = emailId` (Gmail messageId), so a resent email = new key = not a duplicate. | The keystone dedup guarantee the design *claims* it has is false. Resend → double-credit risk. |
| G4 | **No autonomous re-verify for `pending`.** The ingest verify runs once; if it fails (cold/absent sidecar, `NotImplementedDriver`, fail-closed search) the row is pending forever unless a human clicks Approve. | The 9 stuck deposits. |
| G5 | **`check_no_duplicate` reads a stale, incomplete mirror.** The claimed "pre-post sync" is **not invoked** in the deposit path; the mirror is only a 5-min cron; `clean`-only filter hides quarantined credits. | Duplicates slip through the pre-insert check (your original flag). |
| G6 | **OCR ledger scrape is uncertified.** Only integrity check is running-balance arithmetic over 3 fields (balance/credit/debit); **no per-token confidence floor**; column-band binning bleeds adjacent columns → garbled `reference` (`3J0-97209`, `TR-356496 3685`) and `value_date` (`Stake 07/19/2026`). The dedup date logic rides on the garbled `value_date`. | Every heuristic built on the scrape inherits its unreliability. |

---

## 2. Root cause by error class (with evidence)

### Error A — "said executed but wasn't" (false positives)
**Two independent mechanisms, both hinging on the missing unique link.**

1. **Reconcile soft-match** (`reconcile-graph.ts:129-157`, `writeReconciliations` `:246-283`): matches `phone === && amountCents === && |postedAt−receivedAt| ≤ 2h`, flips to `executed` (`recoverySource='carlos_manual'`). The scraped record has **no direction/class** (`http_server.py:2826-2833`) so a bet-adjustment/withdrawal/clawback of the same amount matches; it consumes the **raw** scrape (no `reconciled=clean` filter, unlike the sidecar gate at `iwcs_ledger_store.py:186`); and it pulls `status ∈ {pending,approved}` and only skips already-terminal rows (`reconcile-graph.ts:197-201, 254`) — so it can mark a **never-gated pending row** executed. `updateTransactionFields` here has **no `requireStatus` guard**. For active bettors with many same-amount movements, a ±2h collision is *common*, not "exceedingly rare" as the comment assumes (`:34-39`).
   - *This session's 3 false positives were the even-looser manual version of the same idea (`find_matching_deposit`, phone+amount, 7-day window, no time bound). Live evidence: Adbiel has 38 ledger rows, Luis 30, Brian 30 — mostly Stakes; a $1/$2/$5 credit among them is coincidental, often a bet payout.*
2. **Journal-ref-trusted-without-delta** (`deposit-graph.ts:972-982`, `:1095-1100`): once a `ledgerRef` is present, both `balanceDriftCheck` and the customer-audit delta check are skipped. Combined with the documented unreliable OCR of the reset Adjust-Balance form (`:966-971`), a hallucinated/mis-read journal id posts an `executed` with no independent confirmation.

**Guards that ARE airtight** (`deposit_idempotency.claim` on `posting_ledger.sqlite3`; the `(source,transaction_ref)` + `idempotencyKey` unique indexes) only stop **replays of the identical email** — blind to resends (G3) and to anything a human did outside the bot.

### Error B — "stuck pending, never posted"
Root cause: **verification is attempted only at ingest and on human Approve; nothing self-heals a failed pending verify** (`poller.ts:65` unread-only; `executor.ts:35` approved-only; reconcile only flips pending→executed if *already posted* in IWCS and no-ops under `NotImplementedDriver`). Two ingest failure strings, two modes: `walletLookup==null` (verify threw → `submitProposalAwaitingLookup`, `store.ts:511`) — dominant cause is `NotImplementedDriver.verifyCustomer` throwing unless `WININ_LIVE==='true'` (`iwcs-driver.ts:386-392, 494-507`) — and `wallet.verified===false` (reachable but search fail-closed, `store.ts:233,238`; `deposit-ingest-graph.ts:370`). The `[recycled]` rows can't be unstuck because tolerant name-match needs an IWCS name to compare and their lookup returned none.

### Error C — duplicate detection unreliable (your flag)
Root cause: `check_no_duplicate` (`deposit_subgraph.py:570-628`) queries a **stale** mirror (5-min cron; the "pre-post sync" in the docstring is **never called** — graph edges `verify_parse_layer → check_no_duplicate → normalize_layout`, no sync node) that is **incomplete** (our own error-path posts skip the mirror-write) and `clean`-only (quarantined credits invisible). The `not_before` date filter rides on the garbled `value_date` (G6). Net: it can neither reliably catch a fresh duplicate nor a manual credit.

---

## 3. The plan (phased, for review)

Guiding principle: **stop inferring; establish the unique link and only act on it.** Each phase is independently shippable and ordered by risk-reduction per unit effort.

### Phase 0 — Stop the bleeding (code-only, no money, do first)
- **P0.1 Disable soft-match auto-flip to `executed`.** In `reconcile-graph.ts`, a soft match must produce a **`needs_review` candidate**, never write `executed`. Only the **hard match** (idempotency-key-in-memo) may auto-reconcile. *Acceptance:* no proposal reaches `executed` without either a graph journal-hard-post or an explicit human confirm.
- **P0.2 Require `requireStatus:'approved'` (or explicit human confirm) on every `executed` write**, including the reconcile path (`updateTransactionFields`) — so a `pending` row can never be flipped without passing the gates.
- **P0.3 Never trust a journal ref alone.** In `balanceDriftCheck`/`writeCustomerAudit`, require the ref **and** a corroborating signal (post-write balance delta OR a re-read of the customer's just-posted row by that ref). If the delta OCR is unreliable, re-read the specific ledger row, don't skip the check.
- **P0.4 Protect the reverts:** confirm the reconcile-poller (P0.1 done) can't re-mark Adbiel/Luis/Brian.

### Phase 1 — Establish the unique link (the real fix)
- **P1.1 Resend-stable payment key.** Derive `transaction_ref` from the **ATH payment identity**, not the Gmail messageId: parse the ATH confirmation/reference number if present, else a stable hash of `(phone + amount + ATH-timestamp-from-body)`. Fixes G3 (resends dedup correctly). *(`idempotency.ts:59-88`, `approve-and-execute.ts:188`.)*
- **P1.2 OCR-robust external reference.** Mint the key in a Crockford-style alphabet (no `O/0/I/1`), write it to the IWCS External-reference/Note on every post (`deposit_subgraph.py:969-982` already writes `external_ref`; standardize the token).
- **P1.3 Validated read-back → 1:1 reconcile.** Read `ext_reference`/note through a **strict token regex + confidence floor**; a token that doesn't match the exact minted shape at high confidence → `unverifiable`, never a match. Then `find_by_ext_reference` / `findHardMatch` become a true unique key and the amount+window heuristic demotes to a *review-only* fallback. Fixes Error A, C at the source.

### Phase 2 — Close the pending gap
- **P2.1 Autonomous re-verify sweep.** New periodic job: `status='pending' AND wallet.customer=null` → re-run `verifyCustomerWithSelfHeal` → recompute `computeMatch` → approve/reject/hold. Bounded attempts + backoff; only runs when the live sidecar is warm. Fixes G4 / the 9 stuck deposits. *(mirrors `poller.ts` structure; must NOT be unread-gated.)*
- **P2.2 Confirm `WININ_LIVE` + Citrix creds** are actually set in the deployed sidecar env so ingest-time verify uses the real driver, not `NotImplementedDriver` (`iwcs-driver.ts:494-507`).

### Phase 3 — Make the pre-insert check real ("look before you insert")
- **P3.1 Live pre-post sync.** Before the write, do a **fresh per-customer balance-history scrape** (or targeted `/ledger/sync`) so `check_no_duplicate` reads current IWCS state, not a 5-min-stale mirror (G5). Sequence it so it doesn't disrupt the Adjust-Balance navigation (sync before `verify_customer` re-loads the customer).
- **P3.2 Always mirror-write our posts** (even on the confirmation/error path) so the mirror is complete.

### Phase 4 — Harden the scrape (reduces reliance where P1 can't reach)
- **P4.1 Per-token confidence floor** on the ledger scrape (adopt `WININ_OCR_MIN_CONF=0.80` from `ocr_read.py:689-714`; `ledger_parse.py:92` currently keeps `conf≥0`).
- **P4.2 Extend the `clean` contract** beyond arithmetic: require strictly-parseable `value_date` (pure `MM/DD/YYYY`) and shape-valid `reference`/`ext_reference`; otherwise `unverifiable`.
- **P4.3 Fix column-bleed:** bin by full-token-extent overlap (not center-x), reject boundary-straddling tokens, tighten `row_tolerance`/anchor rows on the `transaction_id` y (`ledger_parse.py:147-210`).
- **P4.4 Classify direction:** capture credit/debit + tx-class in the scraped `IwcsDepositRecord` so any residual amount-matching can exclude payouts/withdrawals (`http_server.py:2826-2833`).

---

## 4. What to fix first (my recommendation)
**Phase 0 today** (pure code, no money, directly stops the false-`executed` class and protects the reverts), then **Phase 2** (unstick the 9 pending — that's the money you're owed), then **Phase 1** (the durable unique-link fix that makes reconciliation trustworthy going forward). Phases 3–4 harden what remains.

Money-safety rule to adopt now, independent of code: **a deposit is `executed` only with a journal-confirmed post the bot performed, or an explicit operator confirmation. A same-amount credit is never, by itself, proof of execution.**

---

## 5. Client call — Carlos de Varona, 2026-07-22 (confirms the root cause live)

Carlos logged into IWCS during the call and checked the bot's "executed" deposits against his employees' manual postings. **He found the bot double-deposited:**
- **Hector Luis (939-243-8366):** employee "Lewis" posted it AND the bot posted it (bot note = "DVO") — customer now holds $20.28, Carlos has to "bring it down" (reverse).
- **Manuel Rivera:** employee "Suso" posted at 9:25; the bot posted the $20 ~3 hours later — customer double-credited, Carlos reversing.
- **Luis (…666):** employee posted 12:14; bot posted 12:33 — double.

**This is exactly the diagnosed root cause:** the bot cannot reliably detect an *out-of-band manual credit* (an employee posting the same deposit) before it posts, so it double-credits. Travis described the *intended* guard on the call ("phone + first name → pull history → was there a same-amount deposit today → flag duplicate"), but it is **not catching the employees' manual deposits** — because `check_no_duplicate` reads a stale/incomplete mirror, not live IWCS (gap G5), and there is no unique deposit→credit link (root cause).

**Reframing:** the four bot posts were *technically* journal-confirmed, but Hector/Manuel/Luis were **duplicates of manual employee deposits**, not clean reconciliations. Preventing this is priority #1 — it makes Phase 3 (live "look before you insert") and Phase 1 (unique link) the top of the list, and it's why Carlos wants a restricted window.

### Operational decisions from the call
- **Run the bot 8PM–6AM PR only. HARD STOP at 6AM** — Carlos's night employee (older, wakes early) starts doing mobile deposits at 6AM; the bot must be down by then so bot + human don't double-post. (Confirms the saved test-window memory.)
- Nightly cadence of ~10 min is acceptable (customers don't expect instant at night); don't run faster (bot-detection / account-lock risk on IWCS).

### Action items Travis committed to (observations to fix)
1. **Prevent double-deposits (P0/P3):** detect an employee's manual same-amount deposit *live* before posting. This is #1.
2. **Mobile-vs-home lookup:** Carlos verified Julio Rodríguez, Anthony Pagán, Victor Ruiz are all findable under **mobile** phone, yet the bot flagged them "not in IWCS." Confirm the search uses Mobile first (it does — `enter_phone`), so the real cause is the ingest-time verify not completing (gap G4) — the re-verify sweep (P2.1) fixes it. Take note per Carlos's request.
3. **Name-match rejects (Pedro Alamo):** improve accents / non-accents / nickname handling; Pedro Alamo matched but his employee had already posted (correctly NOT duplicated — that path worked).
4. **UI:** add a timestamp in **PR time** to the ledger (times currently show in Travis's TZ, confusing).
5. **Later:** bot should send the ATH confirmation email back (Carlos: "easiest part," not urgent). **Next project:** automate **payouts** (paying winnings via ATH; doesn't need to be instant).
6. **Business:** invoice next week; reconvene each morning to review the overnight window's use cases.
