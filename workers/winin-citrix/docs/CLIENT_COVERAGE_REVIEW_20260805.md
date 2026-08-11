# Root cause analysis: 5th World deposit automation, 2026-08-05

Trigger: Devo's report of 2026-08-08. 123 ATH transactions, "15 processed by the
AI", 5 doubles, 2 of them four hours late, 3 reversed, 2 awarded and lost.
Written 2026-08-11. No code changed. Worker PAUSED at 12:45 CEST 2026-08-11.

## 1. Method

The report describes one symptom ("inconsistent") that is in fact four
independent failure chains with four different root causes. The decomposition is
done in this order, because a later branch cannot be reasoned about until the
earlier one is measured:

1. Build the funnel: demand, queued, attempted, posted, correct. Locate where
   volume is lost, so we are not explaining a loss that did not happen.
2. For each loss, take the recorded proximate reason and walk it back until the
   cause is a design decision rather than an event.
3. For each candidate root cause, state a falsifiable test against data already
   on disk, and record the result. Anything that survives is a root cause;
   anything that does not is a contributing factor.
4. Only then map corrective actions, one per root cause, each with an acceptance
   test that would have failed on 8/5.

Sources, all primary: `CAO.sportsbook_emails`, `CAO.winin_process_ledger`,
`CAO.winin_deposit_holds`, `CAO.iwcs_ledger`, `CAO.iwcs_ledger_scrapes`,
`~/.local/state/winin-reconcile/reconcile.log`, warmkeeper log, worker source.

## 2. The funnel for 2026-08-05 (Puerto Rico time)

| stage | count | measured from |
|---|---|---|
| ATH deposit emails received | 123 | `sportsbook_emails`, all `parse_ok` |
| reached the deposit subgraph | 36 | distinct idempotency keys in `winin_process_ledger` |
| posted | 19 | `click_adjust_account` status ok |
| posted on time (same hour as the email) | 15 | post time minus email time |
| posted 3 to 6 hours late | 4 | 217, 245, 361, 375 minutes |
| duplicates created | 5 | Devo, corroborated below |
| duplicates reversed by staff | 3 | `iwcs_ledger` rows described `down doble` |
| duplicates awarded (money lost) | 2 | $93 + $14 = $107 |

Devo's "15 processed" is exactly our 15 on-time posts. His counts and ours agree
at every line, including both awarded doubles by name and cent, and his
handwritten 8/8 sheet (Ivan Padilla 8 min, Roberto García 17 min, Romuald Martir
15 min) matches our ledger to the minute. The two records are independent, so
the funnel above can be treated as fact.

**87 of the 123 never reached the deposit subgraph at all.** That is the single
largest number in this analysis and it is a throughput loss, not a decision.

## 3. Branch A: throughput. Why 36 of 123 were attempted.

**Proximate.** 48 hold events on 8/5, of which 41 are `CUSTOMER NOT RESOLVED`.
Across 8/4 to 8/9 the sub-reasons bucket as:

| sub-reason | count |
|---|---|
| search page unreachable, visible screen is `login` or `None` | 145 |
| search form not locatable (OCR anchor `Mobile phone`, home-phone retry) | 38 |
| phone does not resolve to any IWCS customer | ~40 |
| name on screen differs from the email, refused | ~25 |
| customer-name read empty or garbled | 13 |
| phone returns 26 results, ambiguous, refused | 2 |

The cost is visible upstream too: 721 search-subgraph runs on 8/5 to produce 36
attempts, and `verify_match` failed 433 times against 284 successes.

**Walk it back.** The dominant reason is the console sitting on a login screen
mid-run. This was already root-caused on 2026-07-29
(`WHY_THE_IWCS_SESSION_DROPS_20260729.md`) and the chain is:

`winin_warmkeeper.sh` pre-empts the FortiGate 8-hour ceiling by
`docker compose up -d --force-recreate winin-vpn` → the container's network
namespace is replaced → every TCP connection through it dies, including the
ICA/CGP transport carrying the Citrix session → the session is lost while the
client is still alive and auto-reconnecting → the single re-warm is spent 14
seconds later while the tunnel is still settling, so it cannot succeed → the
600-second two-strike cooldown then suppresses every further attempt.

Measured then: 11 min 38 s of blind console per cycle, ~3 cycles a day.

**Test.** If this is still the live mechanism, today's warmkeeper log must show
the same signature. It does, continuously:

```
12:34:01 warmkeeper: session COLD, client STILL RUNNING (pid 207491) — window lost with a live client
12:34:01 warmkeeper: re-warm SUPPRESSED: last attempt 9m ago (2-strike IWCS lockout)
```

**ROOT CAUSE A.** The keep-alive destroys the session it exists to preserve, and
spends its one recovery attempt at the only moment that attempt cannot work. The
remediation was written on 2026-07-29 and deliberately not applied ("wants a
rested decision and a watched first cycle"). It is still not applied. This is
therefore a known, documented, unremediated root cause, not a new discovery.

Contributing factors, separate work: 339 of 1,211 scrapes since 8/3 failed
outright, 108 of them `page_state: WRONG CUSTOMER`; there is no name-variant
table, so `Jacob Stiles` vs `jake stiles` and `Isander Manuel` vs
`isander rivera` are refused as mismatches.

## 4. Branch B: duplicates. Why the money gates approved them.

The first hypothesis was a race: the human posted inside our 3-minute run, so
the gate was right when it looked and stale by the time we clicked. **That
hypothesis is refuted.** The evidence:

`pre_post_sync` performs a live per-customer balance-history scrape immediately
before `check_no_duplicate`, and IWCS lists newest first
(`ledger_scrape_subgraph.py:627`). So the newest rows it returns are a direct
measure of what the gate could see.

**Olvin Rodriguez, `9394188050`, our $93 post at 12:11:**

| scrape | rows | pages | newest value_date returned | stop reason |
|---|---|---|---|---|
| 12:07:02 | 20 | 2 of 9 | **2026-08-04** | `passed_target_date` |
| 12:10:50 | 63 | 9 | **2026-08-03** | `pager_unreadable` |
| 19:29:39 | 5 | 5 | 2026-08-05 | `last_page` |

All five of that customer's 8/5 transactions, including the staff credit
annotated `12:02pm USD.` and our own post, enter the mirror for the first time at
**19:29:39**, seven hours after we posted.

**Ivan Padilla, `7873634296`, our $14 post at 11:57:** the 11:54:14 and 11:57:17
scrapes contributed zero new rows. All thirteen of that customer's 8/5
transactions first appear in generations `22:00:22` and `22:43:23`.

So in both cases the duplicate gate ran, reported ok, and approved the post while
holding **no same-day data whatsoever** for that customer. It was not beaten by a
race. It was blind.

**Systemic measurement.** Of the 66 posts between 8/3 and 8/11, the pre-post
scrape returned at least one same-day row for **9**. For **57 (86%)** it returned
nothing dated that day. Across all August rows, only 42.5% become visible in our
mirror on the day they occurred; the median lag is one day.

**ROOT CAUSE B1.** `pre_post_sync` treats "the scrape completed" as "the mirror
is current". It has no post-condition requiring the read to contain the day being
posted into, so a read whose newest row is D-1 satisfies the money gate. 86% of
posts were approved on that basis.

Two further structural holes, independent of B1:

**ROOT CAUSE B2.** `find_by_ext_reference`, the gate meant to catch our own
re-post, queries the mirror's `ext_reference` column. Our idempotency key is not
written there: it lands in `description`, and `ext_reference` in practice holds
IWCS values like `Slip`, `ATH`, `TR-358139 223`. Of 66 posts, **0** are findable
by `ext_reference`. In `description` only 19 are exact, 3 are OCR-garbled
(`19fd29e10a6b1ca1` read back as `19fd29e10a6bical`) and 44 are absent. The
self-duplicate gate is inert.

**ROOT CAUSE B3.** Our posts are indistinguishable from a human's. They are made
under the shared IWCS login (`created_by_user` = `jsemiday`), `is_ours` is set on
6 of 10,707 mirror rows, and the reference is usually missing. A staff member
looking at the account cannot tell the deposit was already handled, which is why
the reversals exist at all. `find_matching_deposit(clean=True)` also skips
quarantined rows, and the `7875273666` staff credit is `quarantined_math` with
`credit_cents = 0`, so it was invisible to both the clean and the uncertain
lookup.

**Corroboration from IWCS itself.** Rows described `down doble` are staff
reversing a duplicate. Every one maps to a bot post: 8/4 five of them
(`7876393035`, `7874232411`, `7874538237`, `7874870812`, `9392331819`), 8/5 two
(`7879670491` $11 and `9392072271` $1, both of them our late posts), 8/6 two
(`9395993576`, `9394944982`). This is an independent count of the damage that
does not depend on Devo's tally or on ours.

## 5. Branch C: the four-hour posts.

**Proximate.** Four posts on 8/5 ran 217 to 375 minutes behind the email. On 8/7
all four posts that day ran 135 to 314 minutes behind, and nothing was posted on
time at all.

**Walk it back.** The only freshness gate on the write path is
`deposit_pipeline._stale_deposit` (lines 83 to 96), which returns True only when
the email's PR date is earlier than today. A deposit received at 14:02 is still
eligible at 20:17 the same day. The delay itself is Branch A: the session was
down, the queue accumulated, and the drain posted it on recovery.

**ROOT CAUSE C.** The freshness gate is expressed in calendar days while the
business constraint is minutes. Any queue drained after an outage will post work
that a human has already done. Both 8/5 reversals are from this class, so this
root cause alone produced two of the five duplicates.

Related, and separately dangerous: the 20:39 post on `7879670491` clicked Adjust
and then errored on `read_confirmation`, `validate_posted_once`,
`strict_zero_check` and `confirm_net_reconciled`. Money moved and we did not
verify it.

## 6. Branch D: why none of this raised an alarm.

- The monitor reported `overall: GREEN` while `iwcs_logged_in: false`. Liveness
  of the container and the tunnel is being reported as health of the business
  function.
- The Gmail ingest died on 2026-08-10 at 08:10 PR with `invalid_grant`, "Token
  has been expired or revoked", consistent with the password change. 8/9 took 102
  emails, 8/10 took 2, 8/11 has taken none, against a baseline of 80 to 123 a
  day. `gmail-ledger/health.txt` went AMBER at 14:10 CEST on 8/10. Nothing pages
  anybody, so it was found by inspection three days later.
- Devo could not stop the system. He disconnected the mailbox and changed a
  password, and it still posted, because arming is the env assignment on the cron
  line and any already-ingested item stays eligible until midnight PR. The real
  brakes (`/var/lib/winin-worker/PAUSE`, `NOWRITE`) require shell access on this
  host.

**ROOT CAUSE D.** Observability measures component liveness, not business
outcome. Nothing measures deposits credited within N minutes, or duplicates
created, which are the only two numbers the client cares about. And the operator
who bears the risk has no control surface.

## 7. Root causes

| id | root cause | evidence | duplicates it caused on 8/5 |
|---|---|---|---|
| A | tunnel refresh kills the Citrix session; the recovery attempt is spent while it cannot succeed, then suppressed 600 s | 145 login-screen holds; live warmkeeper log; documented 2026-07-29, unremediated | 0 direct, but it creates the backlog C posts |
| B1 | pre-post sync accepts a scrape with no same-day rows as proof of freshness | 57 of 66 posts approved blind; 12:07 read newest = D-1 | 2 awarded |
| B2 | self-repost gate reads a column our reference is never written to | 0 of 66 findable by `ext_reference` | 0 observed, latent |
| B3 | bot posts are indistinguishable from staff posts, so neither side sees the other | `created_by_user` = shared human login; `is_ours` 6 of 10,707 | all 5, as the reason staff re-entered |
| C | freshness gate is calendar-day, not minutes | `_stale_deposit` lines 83 to 96; 4 posts 217 to 375 min late | 2 reversed |
| D | health is component liveness, not business outcome; client has no brake | GREEN with `iwcs_logged_in: false`; AMBER feed unnoticed 3 days | none directly; it let all of it run |

## 8. Corrective actions

Ordered by money risk removed per unit of effort. Each has an acceptance test
that would have failed on 8/5.

1. **B1. Make the pre-post sync prove currency, not completion.** Require the
   read to contain at least one row dated the deposit's own PR date, or to prove
   the account has no activity that day, else fail closed. Acceptance: replay
   8/5, the Olvin and Ivan posts must be refused.
2. **C. Replace the calendar-day gate with an age gate.** Refuse any deposit
   older than N minutes (start N = 20) and hold it for a human. Acceptance:
   replay 8/5 and 8/7, all eight late posts must be refused; the 15 on-time posts
   must still pass.
3. **B3. Mark our posts so both sides can see them.** A dedicated IWCS login for
   the bot, and a fixed prefix in the reason or description field, so a staff
   member and the mirror can both identify an automated credit at a glance.
   Acceptance: 100% of posts identifiable in the next scrape.
4. **B2. Point the self-repost lookup at the field the reference actually lands
   in**, and match tolerantly enough to survive OCR. Acceptance: the 22 posts
   that did reach `description` are all found; garbled variants match.
5. **A. Apply the 2026-07-29 remediation.** Poll for the Integrated Wallet window
   before spending a re-warm; distinguish a planned rebuild from a failure retry;
   order the operation reconnect, settle, check, then re-warm. Acceptance: the
   post-reconnect outage drops below two minutes on a watched cycle.
6. **D. Alarm on business outcome.** Page on: zero deposit emails in a rolling
   hour against an 80 to 123 per day baseline; any post older than the age gate;
   any `submitted but unverified`; `iwcs_logged_in: false` regardless of tunnel
   state. And give Devo a stop he can operate himself.

## 9. Open questions, one experiment each

- **Why does the balance-history scrape return D-1 as its newest row?** The 12:07
  read stopped at `passed_target_date` after 2 of 9 pages with the newest row
  dated 8/4, on a customer that had five transactions that day. Candidates: the
  default date filter excludes today, the grid was showing a previous query's
  result set, or the date parse is wrong. Resolve by driving one live scrape
  against an account with a known same-day transaction and capturing the rendered
  grid. Until this is answered, action 1 is a guard, not a fix. 53% of successful
  scrapes read fewer pages than the pager offered, so this is not a rare edge.
- **`expected_net_cents` 5500 against posts of $11.00 and $14.00** on
  `7879670491`, with `expected_name` null on both. The expected net does not
  correspond to the amount for that customer. Unexplained.
