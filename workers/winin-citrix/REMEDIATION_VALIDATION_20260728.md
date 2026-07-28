# Remediation and validation, 2026-07-28

Written after the hour long outage the same evening as the first two live
reconciliations. The outage was self inflicted: a destructive failover test took
production down shortly after it had been brought up. What follows is what was
actually fixed, what was measured, and what is still wrong.

## The root cause, stated plainly

Nothing was wrong with the reconciliation logic. Three separate things were
wrong with the machinery around it, and each one was mistaken for the others.

**1. The re-warm destroyed the session it existed to heal.**
`warm_session.py` enters ACCESS_ORDER at `storefront_login`, immediately
upstream of `launch_wfica` and its unconditional `pkill -f "Xvfb :99"`. So the
recovery path killed the display on entry. If the rebuild then failed for any
reason, and the tile lookup was fragile enough that it often did, a healthy
console was taken down and not replaced. Fixed by `recover_session.sh`, which
exits 0 when already warm and never kills a live display.

**2. The published tile was on the page and we were rejecting it.**
`wait_for_tile` waited for `state="visible"` on an element the store renders
attached but not yet painted. Changed to `state="attached"` with `force=True`
clicks.

**3. Serialisation was being reported as failure.**
This is the one that produced the most misleading numbers. There is exactly one
Citrix session. `/verify`, `/deposit` and `/ledger/sync` all need it, so a
display lock serialises them, which is correct. But the waiter budget was 180s
while a legitimate holder's normal work is longer than that: a single `/verify`
was measured waiting 2m55s just to acquire. Anything queued behind one verify
plus one reconcile timed out through no fault of its own, and the tick reported
`ok=0 fail=8`. Nothing was broken. The measurement was.

## What the numbers actually said

The evidence that reframed the whole investigation was `/ledger/sync` outcomes
bucketed by hour. During the healthy daytime window: 15 successes against 1
failure. During the outage hour: 1 success, 78 x 404, 60 x 503.

That ratio matters because the 404s had been read as a systemic bug in the sync.
They are not. They are what a dead session looks like from the outside. Fix the
session and they go away. Chasing them as a sync defect would have been weeks
spent on a symptom.

## Fixes landed

    c416ae5   waiter budget 180s to 600s, and a 503 now defers a customer to the
              next tick instead of counting a failure and burning the batch
    5e713da   retry_on_home_phone now recovers a dimmed console like enter_phone
              already did
    c508299   ops/validate_winin.py, a harness that emits a verdict
    cc14607   tile visibility fix
    48a7928   non destructive session rebuild
    35832b7   warmkeeper points at that rebuild

## The validation harness, and why it is shaped this way

`ops/validate_winin.py` reads only what the system already writes and prints
PASS or FAIL per check with the number that decided it. It exists because on
this one day the same thing was declared fixed four times off a single
observation and was wrong three of those. A dashboard invites that. A verdict
does not.

The design point that matters is what counts as converged.

Some deposits are held because the RPA correctly REFUSED them. The ATH Movil
sender name does not match the registered account holder, for example Omar
Landor resolving on screen to Yadiel Lando. Those are right answers. They will
never clear without a business decision. So a criterion of `needs_review == 0`
can never pass, and a check that can never go green gets ignored, which is worse
than having no check at all.

Holds are therefore classified, and only TRANSIENT holds count against health.

Classification is per PHONE, not per row, and that distinction was earned.
Phone 7873682380 has two outstanding deposits. One is refused on identity. The
other merely failed to resolve. Judged per row, the second looks like an
unexplained fault that ought to drain. It never will: when the search does
succeed it lands on the same mismatched customer and refuses identically. One
identity refusal anywhere on a phone marks that phone blocked pending a business
decision. This is derived from the data rather than from a hardcoded name list,
so it generalises to whoever turns up next.

Mechanical misses are counted separately, so a business block can never hide an
RPA defect. That separation is not decorative. It is what surfaced the
Home-phone retry bug within minutes of the harness first running.

## What the harness found immediately

`enter_phone` has dismissed a stuck Chrome `alert()` and re-located the form
since 2026-07-22. `retry_on_home_phone` never did, and it is the leg that runs
straight after a Mobile search that found nothing, which is exactly when a
leftover dialog is most likely. The leg most exposed to the failure was the one
without the recovery. A $40 deposit was held on it while the identical condition
self healed on the mobile leg of the same graph.

## Current verdict

Over a 20 minute post fix window: session uptime 100 percent, zero 503s on
`/ledger/sync`, reconciler running. José Bauzá ($680) reconciled during the
validation run itself, which is what a transient hold draining looks like.

Remaining holds are two deposits on phone 7873682380, both blocked on identity,
plus one on 7872259578 which is the Home-phone retry defect now fixed but not
yet re-driven.

## The fourth machinery fault, found at 22:43 the same evening

The session went cold again at 22:31 and stayed cold for twelve minutes with a
healthy tunnel underneath it. The warmkeeper logged `session COLD` every minute
and did nothing, because `recover_session.sh` was answering
`another recovery in flight` on every call while no recovery was running.

Root cause is the descriptor leak that `sidecar_watchdog.sh` already carries a
long comment about, present unfixed in the recovery script. The script takes its
flock on fd 9 and then launches the Citrix client in the background. The client
inherits fd 9 and outlives the script by design, so it holds the recovery lock
for as long as it runs. `fuser` on the lock named the client process as the
holder. Recovery was therefore disabled from the moment it first succeeded, which
is the same shape as the watchdog fault: it looks installed and healthy while
doing nothing at all.

The client holding the lock was itself stranded. A screenshot of :99 showed the
VDA presenting a Windows domain sign in prompt, `Sign in to: PLAYSHOT`, not the
IWCS console. Nothing on our side can answer that prompt. So the one process
capable of blocking recovery was the one that most needed replacing.

Fix is one token, `9>&-` on the client launch and on the conditional Xvfb launch,
matching the watchdog. Sequence that restored service: kill the stranded client
(never the display), clear `.rewarm.stamp` so the cooldown did not mask the
retry, let the warmkeeper cron own the relaunch. The 22:46 tick captured a fresh
`.ica` and had the console back at 22:47:02 on `Integrated Wallet :: Balance
history`, logged in as jsemiday. Eight seconds from launch to painted, so the
earlier 96 second render timeouts were not slowness, they were this.

Second half of the same outage: the sidecar had latched. `auth_failure_latch`
tripped at 20:30:05Z on `iwcs-full-login: StoreFront phase: subprocess timeout
after 90s`, taken during the window when recovery was blocked. The latch is
process local and every Citrix touching endpoint answers 503 while it is set, so
a warm console still buys nothing. It clears only on restart, which is correct
for a credential failure but this was a timeout, and the fresh capture at 22:46
had just proven the StoreFront path healthy. Restarted through the engineered
path: signal the uvicorn, let the watchdog rebind. Back with the latch clear,
`session_state` warm, and `execute_enabled` false, which was verified in `.env`
before the restart rather than after, since the process reads the flag at
startup.

Standing lesson, now twice: any long lived child launched from a script that
holds a flock must be given `9>&-`. Both watchdogs and the recovery script now
do. Anything else added later that backgrounds a survivor needs the same.

## Still wrong, and not fixed here

**The test suite is red at HEAD and cannot be trusted as a gate.** 16 tests fail
deterministically, unrelated to any change in this document: 10 in
`test_http_server.py` returning 401 (still 401 with the deployed token, so not
purely environmental), 5 in `test_access_subgraph.py` with
`KeyError: 'login_submitted'`, and 1 in `test_monitor_iwcs_window.py`.

**Three money path fail closed tests read the live display.**
`test_name_mismatch_fails_closed`, `test_unreadable_name_fails_closed` and
`test_garbled_name_diagnosed_not_called_mismatch` inject nothing, so they fall
through to whatever IWCS happens to be showing. They passed at HEAD by luck and
failed mid session because the ledger sync was driving the screen at that
moment. A safety test whose result depends on screen state can go green while
the gate it guards is broken. These are the tests protecting the money path.

**The mirror double count.** `_mirror_our_post` writes
`transaction_id=int(zlib.crc32(idempotency_key))`, so the later real scrape adds
a second row for the same credit.

**The Finance table mislabels `needs_review` rows as outstanding** in red, while
the KPI tile uses the summary. Two views of the same data disagree on screen.

## Business decisions outstanding

Whether to credit when the sender name differs from the account holder: Omar
Landor to Yadiel Lando, and marcis flores rivera to Reinaldo Mar. The RPA is
refusing these correctly and will keep refusing until somebody decides.

Carlos's 6, 7 and 8am PR beta slots fall outside the agreed 8PM to 6AM write
window.
