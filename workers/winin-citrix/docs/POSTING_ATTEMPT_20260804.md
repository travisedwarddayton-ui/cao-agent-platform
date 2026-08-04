# Armed posting attempt, 2026-08-04

**FINAL OUTCOME (10:58 UTC): deposit 7874503261 $20.00 POSTED, IWCS journal ref
99087.** First deposit posted since 2026-07-28. Verified independently: the
executor ledger shows `committed ref=99087`, and IWCS itself reads
`balance 20.00` against a pre-post balance of 0.00. It cleared
`validate_posted_once`, `strict_zero_check` and `confirm_net_reconciled` on the
way through, and `sportsbook_emails.reconciled` flipped to true with the ref, so
it left the Finance view's outstanding list.

It posted only because five defects were fixed first (listed at the end). The
overnight window itself produced nothing; the post landed at 06:56 PR under an
explicit window override authorised by Travis, the window having closed at 06:00.

Still outstanding: 7876886948 $5.00 (yan torres) — held on identity, and
currently **unpostable by any path**; see "The override that was never wired up".

The rest of this document is the failure chain that had to be cleared first. No
money moved during any of the earlier attempts — verified from five independent
sources after each one.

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

## Display-lock contention — and a correction

An earlier draft of this document claimed "292 of 772 `/verify` calls returned
503 today" and blamed display-lock starvation by the agents container. **That was
wrong on every count**, and is recorded here so nobody spends effort on it:

- 292 was over the **whole log** (since ~07-27), not today.
- **Zero** 503s today before my own runs began at 10:02 CEST.
- The 503s are not `DisplayBusy` at all. They are `AuthFailureLatch.check()`,
  which raises 503 on **every** money and sync endpoint once tripped.

Contention is real but modest, and during this session most of it was my own
armed pipeline racing the 3-minute reconcile cron for the one session. The
correct handling is what run_reconcile.sh already does, and what I ended up doing
by hand: take BOTH `winin-reconcile.lock` and the shared `.sync.lock` with a
blocking `flock` so the cron (which uses `-n`) backs off.

The re-verify sweep was also suspected and is **exonerated**: both of today's
customers sit at `reverify_attempts=6`, exactly `WININ_REVERIFY_MAX_ATTEMPTS`,
so the bound is working and the sweep has stopped re-driving them.

## The real silent killer: the auth-failure latch

`AuthFailureLatch` has tripped **7 times** across this log, twice today alone
(01:59 and 08:38 CEST), each time on `iwcs-full-login: StoreFront phase:
subprocess timeout after 90s`.

Once tripped it 503s **every money and sync endpoint** and stays that way until
the worker process is restarted — deliberately, to avoid hammering the shared AD
account into a lockout. But nothing surfaces it. The monitor stays GREEN, the
health endpoint returns `ok: true`, and the only evidence is a field buried in
`/healthz`. Today it sat tripped from 08:38 until I happened to read the health
payload and bounce the sidecar.

This is the same class as the email-ingest silent death: a component that fails
closed, correctly, and then tells nobody. A tripped latch means the deposit path
is dead, and it should page as loudly as a disk-space alert.

Worth noting the two are linked: the latch trips on a StoreFront re-login
timeout, and a re-login is attempted precisely when the session has dropped —
which is what the VPN cycle causes. So one VPN cycle produces both a dead session
and a latched worker.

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

1. ~~Bounded retry on the wallet → Adjust Balance navigation~~ — **done**, `8b2ff55`.
2. ~~Guarantee the search form is clean per lookup~~ — **done**, `a78cd3b`
   (detect-and-repair, gated on a trusted readback frame).
3. **Alert on a tripped auth latch.** It silently 503s the whole money path and
   only a process restart clears it. Highest remaining leverage, because it makes
   every other failure look like something else.
4. **Session liveness that cannot report GREEN on a dead session.** The monitor
   said GREEN with storefront reachable and tunnel up while the Citrix session
   was showing "Network is unreachable" and no Integrated Wallet window existed.
5. Only then: the identity work (surname-contradiction matcher, nickname sweep,
   and the single-matcher cleanup for the TS/Python asymmetry).

Committed this session: `5070244` (Hery/Heriberto), `862623f` (locator upscale
retry), `11bbfc3` (athTimestamp restored to the storage whitelists), `8b2ff55`
(wallet-nav retry), `a78cd3b` (stale search criteria).

---

## Root cause of the auth latch (asked for explicitly, 2026-08-04)

**Our own timeout budget contradicts itself: the parent kills the child before
the child's own waits can possibly complete.**

| | budget |
|---|---|
| parent, `http_server.py:2329` | `subprocess.run(..., timeout=90)` — hardcoded literal, no env override |
| child `goto` | `WININ_SF_GOTO_TIMEOUT_MS` 60s |
| child `wait_password_cleared` | `WININ_SF_LOGIN_TIMEOUT_MS` 60s |
| child `wait_for_tile` | `WININ_SF_TILE_TIMEOUT_MS` **120s** |
| child `open_tile_capture_ica` | `WININ_SF_ICA_TIMEOUT_MS` **90s** |
| child worst case | **330s** |

Two individual child waits (tile 120s, ICA 90s) each meet or exceed the parent's
*entire* budget. On any cold login the parent SIGKILLs the child before it can
either succeed or report a real error.

Evidence:

- **Every** successful `/iwcs-full-login` in the log took the cookie fast path —
  `server reused session, no login form shown` — finishing in ~42s. Anything that
  has to fill the form never returns in time.
- Every cold login dies at exactly 90s: `12:37:11` verify 503 → `12:38:41`
  "StoreFront subprocess timed out". Ninety seconds to the second. That is our
  timer, not the remote system.
- The one time a genuine error ever surfaced (07-31, `published tile
  'PR-ST-IWCS' did not appear after login`) was a fail-*fast*.

How the drift happened — a one-sided fix:

- `e0054ed` "subprocess-isolate /iwcs-full-login StoreFront phase" introduced
  `timeout=90`.
- `5e22c2f` "harden Citrix access over a marginal tunnel" **raised the child's
  tile/ICA waits** and never touched the parent. Its own comment explains the
  intent: *"over a freshly-established FortiGate tunnel the StoreFront apps grid
  + .ica issue can be slow... These waits are non-mutating (no extra credential
  submission), so a bigger timeout is lockout-safe."* Correct reasoning, applied
  to one side only.

Why it is worse than a failed login: the child can be killed *after* submitting
credentials but before confirming the outcome, leaving a partial authentication
against the shared AD account — precisely the lockout risk the child's generous
timeouts were written to avoid.

The latch message (`StoreFront phase: subprocess timeout after 90s`) reads like
the remote side is slow and sends you to the tunnel. The 90 is ours.

**Fix:** derive the parent budget from the child's configured waits so the two
cannot drift, make it env-tunable, and add a test asserting
`parent > sum(child waits)`.

## The override that was never wired up

yan torres ($5, 7876886948) cannot be posted by any existing path.

IWCS holds the account as `Jose Yandel`; the ATH sender is `yan torres`. Same
email on both sides (`yandeltorres50@icloud.com`), IWCS username `yantorres` — he
is Jose **Yandel Torres**, IWCS showing first+middle and ATH showing
middle+surname. The identity gate refuses, correctly: different first names, no
shared token, no nickname link.

The system anticipated exactly this. `types.ts` documents
`operatorOverrides.nameVariant`, unlocked by an audit entry with
`reasonCode='manual_override_name_variant'`, and `approve-and-execute.ts` honours
it for "the rare case the tolerant matcher still can't reconcile two legitimate
variants of the same person."

**Nothing writes it.** Grep across all TS/JS and the dashboard returns three
hits: a type comment, an explanatory comment, and the read. No endpoint, no UI
control, no code path produces it. The consumer has been waiting since it was
written for a producer that does not exist — so it has never fired.

And the Python pipeline, which is what actually posts, has no override concept at
all, so even a correctly-written audit entry would not reach it.

Net: an operator's approval of a legitimate name variant has no route to the
money path. Not policy, not a bug — a missing half of a feature.

## Where "outstanding" actually comes from

Recorded because I got this wrong mid-session and it wasted time. The Finance
view (`/api/sportsbook/finance-today` → `analytics.finance_today()`) reads the
lakehouse table **`sportsbook_emails`** and derives status from its `reconciled`
boolean, joined to `winin_deposit_holds` for the needs_review third state.

It does **not** read Mongo `winin_customers`. So `execution: null` on the Mongo
transaction doc does NOT mean the dashboard shows the deposit as outstanding —
Julio's row flipped to `reconciled=True ref='99087'` and left the list while his
Mongo doc still said `status=approved, execution=null`. That Mongo/executor
inconsistency is real but secondary; do not diagnose "shows as unprocessed" from
it.

## The pattern worth naming

Four defects this session share one shape — a correct idea applied to one side of
a pair:

| gate | hardened side | unhardened side |
|---|---|---|
| search re-entrancy | retry leg blanks Mobile | mobile leg never blanked Home |
| StoreFront timeout | child waits raised to 330s | parent kill left at 90s |
| menu navigation | Home-phone leg got a retry | wallet-nav leg got none |
| operator override | reader implemented | writer never built |

It predicts where the next one will be: look for the sibling that did not get the
fix.
