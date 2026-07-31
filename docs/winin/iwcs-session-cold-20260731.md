# IWCS has been unauthenticated since 08:45Z (2026-07-31)

Probed at 18:10Z after the dashboard reported no IWCS connection. Nothing was
restarted, re-warmed or killed to produce this; every number below is a read.

This is a SEPARATE outage from the deposit-mailbox one in
`deposit-ingest-stalled-20260731.md`. They share a money path and nothing else.

## The banner is right

Latest monitor verdict, `/var/lib/winin-worker/monitor/latest.json`, written
18:05:06Z and therefore fresh:

```json
{"overall": "GREEN", "action": "OK",
 "vpn_container_running": true, "tunnel_up": true, "storefront_reachable": true,
 "iwcs_window_present": true,
 "iwcs_logged_in": false}
```

A Citrix window exists. Nobody is logged into IWCS behind it.

## When, and it was not the email work

From `state.jsonl`, the `iwcs_logged_in` transitions:

```
04:10:09Z  GREEN     window=True   logged_in=True
08:35:05Z  DEGRADED  window=False  logged_in=False
08:45:04Z  GREEN     window=True   logged_in=False   <- unauthenticated from here
...
18:05:06Z  GREEN     window=True   logged_in=False   <- latest, 9h20m later
```

The last authenticated console was before 08:35Z. `session_warm.json` agrees and
then stops: `{"session_ready": true, "ts": 1785486609}` is 08:30Z and has not
been rewritten since, so that file has been claiming a warm session for nine and
a half hours. Same family of failure as the accounts page reporting a revoked
grant as Connected: a status artifact that only ever gets written on success.

The first container action in the deposit-mailbox work was at roughly 15:10Z,
six and a half hours after IWCS stopped being logged in, and only ever touched
the `agents` service. `winin-vpn` was never recreated. The app has issued zero
reconnect requests in the last 60 minutes. This outage predates and is
independent of that work.

## `overall: GREEN` is doing real damage here

The verdict is GREEN because the app runs, the container runs, the tunnel is up
and the storefront answers. It is GREEN in the same breath as
`iwcs_logged_in: false`. A rollup that can read GREEN while the one thing the
money path needs is false is not a rollup worth showing, and it is the reason
this sat for nine hours.

## What the re-warm is actually hitting

61 `WARM_SESSION_RESULT` records in `recover.log`. The recent ones fail two
different ways:

```
"login_submitted": false, "logged_in": false,
"error": "access: login field location FAILED — typing nothing (fail-closed).
          Account untouched; no failed-login consumed."
```

```
"login_submitted": true,  "logged_in": false,
"error": "access: post-login titles do not show an authenticated IWCS console
          (titles=['Integrated Wallet :: Login - Google Chrome', ...,
                   'EDialog_popup', 'Wfica_ErrorOrInfo', ...])"
```

The first is the fail-closed gate working exactly as designed: it could not find
the login field, so it typed nothing and spent no login attempt. The second one
DID submit and did not authenticate, which means it consumed a failed login
against the IWCS account.

`pgrep -c wfica` returns **17**. Seventeen orphaned Citrix clients, each one
left behind by a failed re-warm, and the post-login title check is reading a
window list full of their `EDialog_popup` and `Wfica_ErrorOrInfo` dialogs. That
is the most likely reason the login field cannot be located: the automation is
looking at a screen owned by a pile of dead clients.

## The lockout guard is currently the thing protecting the account

Every minute, `warmkeeper.cron.log`:

```
warmkeeper: session COLD (no warm Integrated Wallet window) → re-warm
warmkeeper: re-warm SUPPRESSED: last attempt 9m ago (2-strike IWCS lockout)
```

It is suppressing, not retrying. Given that one attempt already burned a failed
login, that suppression is the only thing standing between us and a locked IWCS
account. **Do not force a re-warm to "just try once" without deciding that
consciously.** A tunnel drop at 17:47Z was reconnected by the warmkeeper at
17:47:05Z and the sidecar came back at 17:48:01Z, so the VPN layer is healthy and
is not what needs attention.

## Recommended order, none of it done yet

1. Reap the 17 orphaned `wfica` clients. NOT Xvfb (:99) — killing the display
   destroys the session and the rebuild can fail. There is no authenticated
   session left to lose, so the clients are safe to clear; the display is not.
2. One re-warm. Exactly one, watched, on an explicit go.
3. If the login field still cannot be located, read
   `/tmp/winin-ops/iwcs_loginpage.png` before typing anything at all. The
   fail-closed gate is the correct behaviour; the screenshot is what tells us
   whether the page changed or the window stack is simply wrong.
4. Separately, make the rollup honest: `overall` must not be able to read GREEN
   while `iwcs_logged_in` is false, and `session_warm.json` needs a staleness
   horizon so a nine-hour-old success stops presenting as current.
