# Armed posting attempt, 2026-08-04 overnight window

Outcome: **nothing posted. No money moved — verified from five independent
sources after every attempt.** Two defects fixed and committed; three more
isolated; one process error of mine recorded below.

## What was attempted

Deposits in scope (today's PR date only — `_stale_deposit` correctly holds
everything from 08-03):

| phone | customer (ATH) | amount | outcome |
|---|---|---|---|
| 7874503261 | Julio Rodríguez | $20.00 | never posted, see chain below |
| 7876886948 | yan torres | $5.00 | correctly held: IWCS holds `Jose Yandel` |

## Money-state verification (repeated after every attempt)

| source | reading |
|---|---|
| live IWCS balance | 0.00 |
| `CAO.iwcs_ledger` mirror | 97 rows for 7874503261, **zero `is_ours`** |
| worker log | no `adjust_balance`, no `deposit: mirrored` |
| pipeline posting ledger | 0 claims |
| sidecar posting ledger | 6 rows, newest 2026-07-28 |
| Mongo | `execution: null` |

Also pre-flighted the resend risk: all 158 pending payment identities grouped by
(phone, amount, ATH Fecha) → **0 duplicates**, so the missing dedup key was not
an active hazard for this batch.

## The failure chain, in the order it was hit

1. **Auth-failure latch tripped** since 06:38 UTC on a StoreFront re-login that
   timed out at 90s. It 503s every money and sync endpoint. The session itself
   was fine — read the PAGE, not the window titles, and found a live details
   page. Cleared by bouncing the sidecar through the watchdog (Xvfb and the warm
   Citrix session untouched).

2. **`locate_form` OCR scale** — 222 of 1,096 calls (20.3%) aborted with
   "anchor 'Mobile phone' not found". Root cause: full-page OCR at native scale
   drops small labels (1x MISS, 2x conf 0.95 on the same frame). **Fixed,
   committed `862623f`.** Directly unblocked Julio's lookup, which had failed
   9× overnight and then verified clean:
   `customer "Julio Rodriguez", Open, can_log_on true, compliance_block null`.

3. **Wallet → Adjust Balance hover race.** The armed run reached the final step
   and refused: `Adjust Balance form did not render. Observed
   page_title='Balance history' submit_button='Search'`. The error tells you to
   recalibrate `adjust_balance_item`; **that advice is wrong.** Measured the live
   dropdown by OCR:

   ```
   Transactions search  centre_y=151
   Balance history      centre_y=177
   Adjust balance       centre_y=204   <- configured coord is [215, 204]
   Payments history     centre_y=231
   ```

   The coordinate is exact. Replaying the identical production sequence (hover
   Wallet 0.5s → move to 215,204 → dwell 0.25s → click) **succeeded**, landing on
   `/iwcs/jsps/cs/wallet/adjustaccount.faces`. So it is an intermittent hover
   race, not geometry. Observed while probing: with the cursor on the menu item,
   the Wallet tab keeps its highlight and no item highlights.

   **No retry exists.** The chain is linear —
   `open_wallet_dropdown → click_adjust_balance → verify_form_visible →
   select_transaction_class` — and every downstream node short-circuits on
   `state["error"]`. One intermittent miss kills the deposit even though
   re-opening a menu moves no money. Same shape as the Home-phone retry bug
   already fixed in `test_home_phone_retry_recovery.py`: a recoverable condition
   self-heals on one leg and fails the graph on another.

4. **Search re-entrancy, still live.** A later run held with
   `phone 7874503261 did not resolve to a customer (landed on 'search')`. The
   live search page showed `Home phone: 7876886948` — the *previous* customer's
   number — left populated. IWCS ANDs every criterion, so the next lookup matches
   nothing. `enter_phone` does click Clear first and the derived Clear coordinate
   is correct (verified: lands squarely on the button at 477,453), so the dirty
   field is being written after the clear by the Home-phone retry leg and is
   surviving into the next lookup at least sometimes.

5. **VPN container cycled mid-run**, destroying the Citrix session. Final state:
   `Cannot connect to "10.101.116.42 - PR-ST-IWCS" / Network is unreachable`,
   with only `Citrix Workspace` / `wfica` windows left and no Integrated Wallet
   window. The pipeline detected this correctly and skipped —
   `stop_reason: session_unavailable`, 0 deposits touched.

   **The monitor reported GREEN throughout** (storefront reachable, tunnel up),
   because the infrastructure came back even though the session did not. Monitor
   GREEN is not evidence of a live session.

   Not re-warmed: re-login carries account-lockout risk on the shared AD account
   and needs an explicit go-ahead.

## Display-lock starvation

292 of 772 `/verify` calls returned 503 today. The agents container polls
`/verify` roughly every 3 minutes and holds the display lock; the ledger sync
logged 232× 404 and 76× 503 and repeatedly deferred. An armed pipeline run has to
contend for the same single Citrix session, which is why a 2-item run takes
10+ minutes. Workaround used here: take BOTH `winin-reconcile.lock` and the
shared `.sync.lock` with a blocking `flock` so the 3-minute cron backs off.

## My own error

I ran `ops/deposit_pipeline_run.py` directly under `timeout 700` instead of using
`ops/run_reconcile.sh`. My timeout SIGTERM'd it mid-flight, stranding a PENDING
idempotency claim, and the next run correctly refused with
`idempotency in_flight`. Compounding it, the runner and the sidecar resolve
`WININ_LEDGER_PATH` to **different files**, so the claim was invisible in the
ledger I checked first and looked like a phantom.

Released only after external verification, through the `settle()` contract
(`submitted=False, crashed=False`) rather than raw SQL. Lessons: use
`run_reconcile.sh`; confirm the banner reads `mode=WRITE (armed + in PR window)`
— an early retry of mine matched the *cron's* log line and reported success on a
`mode=live-sync` run that was never armed.

## What is needed before posting can be reliable

1. Bounded retry on the wallet → Adjust Balance navigation (safe: no money).
2. Guarantee the search form is clean per lookup — assert the fields are empty
   after Clear rather than assuming the click landed.
3. Fix display-lock starvation so a posting run is not competing with a 3-minute
   `/verify` poll for one session.
4. Session-liveness that does not report GREEN when the Citrix session is dead.
5. Only then: the identity work (surname-contradiction matcher, nickname sweep,
   and the single-matcher cleanup for the TS/Python asymmetry).

Committed this session: `5070244` (Hery/Heriberto), `862623f` (locator upscale
retry), `11bbfc3` (athTimestamp restored to the storage whitelists).
