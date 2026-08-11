# Why the bot took 15 of 123, and why it doubled: 5th World, 2026-08-05

Written 2026-08-11 in response to Devo's WhatsApp report of 2026-08-08. His hand
count and our process ledger agree line for line, so the numbers below are not a
reconstruction, they are the same event seen from two sides.

## Devo's report, checked against our own data

| Devo | Our data | Verdict |
|---|---|---|
| 123 ATH transactions on 8/5 | 123 rows in `CAO.sportsbook_emails` for 2026-08-05 PR, all `parse_ok` | exact match |
| 15 processed by the AI | 19 posts (`click_adjust_account` ok); 15 within the hour of the email, 4 posted hours later | match, his 15 is the same-hour set |
| 5 doubles | 5 posts land in the two double-producing classes below | match |
| 2 of the doubles 4 hours later | 4 posts on 8/5 ran 216 to 375 minutes behind the email | confirmed, worse than reported |
| awarded: Olvin Rodriguez $93, Ivan Padilla $14 | `9394188050 $93.00` posted 12:11, email 12:02; `7873634296 $14.00` posted 11:57, email 11:50 | exact match |

His handwritten sheet for 8/8 also matches exactly: Ivan Padilla 9:17 to 9:25
(ours 8.1 min), Roberto Garcia 9:31 to 9:48 (ours 16.9 min), Romuald Martir 9:36
to 9:51 (ours 15.1 min).

## The three faults, separately

### 1. Coverage. The session, not the logic, is what fails.

On 8/5 the worker executed 721 search-subgraph runs to produce 36 deposit
attempts and 19 posts. Holds for 8/4 to 8/9, bucketed by the reason we wrote at
the time:

- 145 of ~300: `could not reach the Customer search page (visible screen is
  'login' / None)`. The IWCS session had dropped to the login screen mid-run.
- 38: search form not locatable (`OCR anchor 'Mobile phone' not found`,
  home-phone retry).
- ~40: the ATH phone does not resolve to any IWCS customer.
- ~25: name mismatch, refusing to operate. Some are genuine (`Jan Cruz` vs
  `sergio rodriguez`), but several are the same human under a variant:
  `Jacob Stiles` vs `jake stiles`, `Isander Manuel` vs `isander rivera`.
- 13: name region read empty or garbled (OCR calibration).
- 2: phone returns 26 results, ambiguous, refused.

Every one of these fails closed, which is correct. The point is that the
dominant cause is not identity policy, it is that the Citrix session will not
stay logged in. Fixing session persistence recovers most of the missing volume
without touching a single money gate.

### 2. Doubles, mechanism A: we are racing the staff and neither side can see the other.

Ivan Padilla and Olvin Rodriguez both cleared `pre_post_sync` and
`check_no_duplicate` with a clean mirror, then posted 7.8 and 8.4 minutes after
the ATH email. The gate is not broken. It proved there was no credit at the
moment it looked, and there was not: the employee posted inside our run window.

The duplicate gate can only ever see a credit that already exists. As long as
both a human and the bot are pulling from the same unclaimed queue, a 4 to 25
minute robot will collide with a 5 minute human, and no amount of gate hardening
closes it. This needs a claim that is visible to both sides, or a split of the
queue, not another check.

### 3. Doubles, mechanism B: the staleness gate is calendar based, so a deposit stays postable all day.

`deposit_pipeline._stale_deposit` returns True only when the email's PR date is
earlier than today. A deposit that arrived at 14:02 and is posted at 20:17 the
same day is not stale by that definition, so it posts. That is exactly what
happened:

| email (PR) | posted (PR) | late by | customer | amount |
|---|---|---|---|---|
| 08-05 14:02 | 08-05 20:17 | 375 min | Luis parrilla | $2.00 |
| 08-05 14:38 | 08-05 20:39 | 361 min | (7879670491) | $14.00 |
| 08-05 15:26 | 08-05 19:31 | 245 min | (7879670491) | $11.00 |
| 08-05 15:57 | 08-05 19:34 | 217 min | lorenzo ortiz | $1.00 |

8/7 was worse: all four posts that day were 135 to 314 minutes late, and nothing
was posted on time at all. By four hours the staff has certainly handled it by
hand, so a late post is a double by construction.

Two further findings on that late batch:

- The 20:39 run clicked Adjust and then errored on `read_confirmation`,
  `validate_posted_once`, `strict_zero_check` and `confirm_net_reconciled`. Money
  moved and we could not verify it. That is the SUBMITTED BUT UNVERIFIED class.
- Both posts for phone `7879670491` carried `expected_net_cents 5500` against
  amounts of $11.00 and $14.00, and `expected_name null`. The expected net does
  not correspond to the posted amount on that customer. Unexplained, open.

## Why "I disconnected from email" did not stop it

The arming lives in the crontab line, not in the mailbox:

    */3 * * * * WININ_EXECUTE_ENABLED=true WININ_WRITE_WINDOW_START=0 \
                WININ_WRITE_WINDOW_END=24 .../run_reconcile.sh

Cutting the email feed starves the queue, it does not disarm the worker. Any
item already ingested stays eligible until midnight PR, which is why it "woke up
last night and did 2 of them". The real brakes exist and are file based, and
neither is currently set:

- `/var/lib/winin-worker/PAUSE` stops the drain at the next item boundary.
- `/var/lib/winin-worker/NOWRITE` freezes money while reads and reconciliation
  continue.

As of 2026-08-11 12:40 CEST: no PAUSE, no NOWRITE, cron still `mode: live+write`,
running every 3 minutes and reporting `total: 0` only because the feed is dry.

## Current state, 2026-08-11

- Gmail ingest DEAD since 2026-08-10 08:10 PR. `oauth2.googleapis.com/token`
  returns `invalid_grant`, "Token has been expired or revoked", which is what a
  Google password change does to a refresh token. `gmail-ledger/health.txt` has
  read AMBER since 14:10 CEST on 8/10 and nobody was paged. Last email received
  2026-08-10 09:20 PR. 8/9 took 102 emails, 8/10 took 2, 8/11 has taken none, on
  a feed that runs 80 to 123 a day.
- IWCS session COLD. `iwcs_logged_in: false` while `overall: GREEN`, warmkeeper
  in 2-strike lockout suppression, re-warm suppressed on a loop.
- The worker is still armed. If either the token or the IWCS login is restored,
  it resumes posting immediately, including same-day backlog.

## What has to change, in order

1. Hard age gate on the write path. Refuse to post any deposit older than N
   minutes (start at 20) and hold it for a human instead. This kills the entire
   4-hour double class on its own and is a small, testable change.
2. A visible claim, so the humans and the worker cannot both take the same
   deposit. Either the worker claims in a place the staff screen shows, or the
   queue is split by rule.
3. Session persistence. 145 login-screen holds in six days is the whole coverage
   gap.
4. Alarm on a dead feed. A zero hour on an 80 to 123 per day feed must page
   somebody. The health file already knew at 14:10 on 8/10.
5. Name variant resolution with an approval trail, for the Jacob / jake class.
6. A stop that Devo can operate himself, so he never again has to change a
   password to stop a robot.
