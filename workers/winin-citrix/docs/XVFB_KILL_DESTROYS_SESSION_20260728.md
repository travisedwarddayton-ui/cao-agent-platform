# The re-warm destroyed the session it was meant to heal — 2026-07-28

## What happened

```
16:37  console healthy — "Integrated Wallet :: Customer search"
18:58:14  sudo pkill -f 'Xvfb :99'        <- destroyed it
18:58:15  sudo Xvfb :99 (restart)
18:58:18  wfica winin_launch.ica
   then  StoreFront did not yield a valid .ica —
         published tile 'PR-ST-IWCS' did not appear after login
19:1x  dashboard: "VPN tunnel is up, but there is no logged-in IWCS session"
```

A working session became a hard outage. The dashboard message was correct; the
cause was our own recovery path.

## Why killing Xvfb is fatal

The IWCS session lives ON the display. `wfica` renders the Citrix HDX stream into
`Xvfb :99`, so killing Xvfb kills the session — and the rebuild is NOT reliably
recoverable, because it has to re-login to StoreFront and re-enumerate the
published tile, which is the known-flaky step (historically `Resources/List`
500s). So the destructive "refresh" trades a working session for a possibly dead
one, and spends login attempts against lockout-limited accounts doing it.

## Root cause

`access_subgraph.SubprocessAccessOps.launch_wfica` opens with an UNCONDITIONAL
`sudo pkill -f "Xvfb <display>"` before starting a fresh display. `ACCESS_ORDER`
is `... storefront_login -> launch_wfica -> ...`, and `ops/warm_session.py` enters
the chain at `storefront_login`.

**So every re-warm destroys the session before any node checks whether one already
exists.** The warmkeeper calls `rewarm()` whenever its cheap `warm_ok()` check says
cold — including on a false negative — and that call is unconditionally
destructive.

An earlier guard added in `locate_fields` ("already authenticated -> skip login")
was useless here: it sits THREE nodes after the kill.

## Fix

A pre-graph guard in `warm_session.py`. Before building or invoking anything, probe
the window titles; if an authenticated console is present (`wallet` in title,
`login` not in title — the same test `verify_logged_in` uses), refresh the warm
marker and exit 0. It touches no display, no wfica, no StoreFront, and consumes no
login attempt.

Also: the monitor now refreshes `session_warm.json` whenever it observes a
logged-in console, so the dashboard's "connected" signal stops being a login-EVENT
timestamp read as a LIVENESS signal. Previously a session that stayed healthy all
day never refreshed the marker and was declared cold at the 8h TTL.

## Still blocked at time of writing

The session cannot currently be rebuilt. StoreFront login succeeds; the published
tile does not enumerate:

```
published tile 'PR-ST-IWCS' did not appear after login
(wrong operator role, renamed app, or store still loading)
```

Three attempts, then stopped deliberately — `ATHMOVIL` is an AD account and the
IWCS operator account has a two-strike lockout, so hammering the retry is the wrong
move. StoreFront itself answers HTTP 200 through the tunnel, and the same path
worked at 09:42 today, so this is either transient or a server-side
entitlement/enumeration problem needing Winin IT. The warmkeeper will retry on its
bounded 10-minute cooldown.

## Rule

Never kill `Xvfb :99`, or take any destructive teardown path, while an IWCS session
is live. Probe first; if a console is authenticated, do nothing. Recorded as a
standing hard rule.
