# The keep-alive is what kills the session

**2026-07-29 02:51.** The question carried all night — *why does the IWCS session
drop?* — answered by the one line of instrumentation added for it:

```
02:51:01 warmkeeper: session COLD, client STILL RUNNING (pid 3143645) — window lost with a live client
```

That single bit was the whole point of the death record. **Client alive, window
gone** rules out every hypothesis about the client dying: no crash, no OOM kill,
no `pkill`, no exit. Something took the session away from underneath a healthy
client.

## What actually happened

```
02:46:01  warmkeeper: approaching 8h ceiling (660s) → pre-emptive reconnect + re-warm
02:46:01  reconnect attempt (consecutive failures so far: 0/2)
02:46:03  VPN container RECREATED          (docker StartedAt 00:46:03Z)
02:46:14  reconnect OK — consecutive-failure count reset
02:46:14  re-warm attempted                (.rewarm.stamp)
02:47-02:50  "approaching 8h ceiling" every minute; reconnect AND re-warm both SUPPRESSED
02:51:01  session COLD, client STILL RUNNING — window lost with a live client
```

And the client itself, at 02:51:

```
3143645 Ssl 04:04:26 /opt/Citrix/ICAClient/wfica /tmp/winin-ops/winin_launch.ica -reconnect 2359306
```

`-reconnect 2359306`. The client is not dead, not idle, not confused — it is
**auto-reconnecting to session 2359306**, exactly as Citrix session reliability
is designed to do when its transport disappears. `xdotool` on `:99` agrees:
`wfica` and `Citrix Workspace` windows are present; the `Integrated Wallet`
window is not.

## Root cause

**The tunnel is cycled underneath the session, on purpose, and the session does
not survive it.**

`winin_warmkeeper.sh` reconnects the FortiGate tunnel pre-emptively before the
8-hour ceiling — a deliberate design decision, and a correct one: the ceiling
makes a reconnect unavoidable, so it is better to choose the moment. But
reconnecting means `docker compose up -d --force-recreate winin-vpn`, which
replaces the container's **network namespace**. Every TCP connection through it
dies, including the ICA/CGP connection carrying the Citrix session.

So the component whose job is keeping the session alive is the component that
kills it. Not as a bug — as an unavoidable consequence nobody had traced end to
end.

This is not one bad night. Every tunnel event in the log is followed by a session
loss:

| tunnel event | session outcome |
|---|---|
| 18:56:01 `tunnel DOWN → reconnect + re-warm` | session gone by ~19:00 |
| 02:46:01 `approaching 8h ceiling → pre-emptive reconnect` | session gone by 02:51 |

## Why it then STAYS down

The re-warm that should rebuild the session ran at **02:46:14 — fourteen seconds
after the reconnect returned OK**, while the tunnel was still settling and the
client was mid-auto-reconnect. It could not have worked, and it spent the one
attempt the budget allows.

Every minute after that:

```
re-warm SUPPRESSED: last attempt Nm ago (2-strike IWCS lockout)
```

The 600s cooldown exists for a good reason — a re-warm submits an **IWCS login**,
and that account has a two-strike lockout that a minute-cadence retry would
trip. But it cannot tell the difference between:

- a retry after a failure (must be throttled), and
- the mandatory second half of an action we just took on purpose (must succeed).

So the rebuild is spent at the only moment it is guaranteed to fail, and then
blocked for ten minutes. **That is the outage window**, and it is when deposits
were being held against an empty display all night.

## The model made a prediction, and the prediction held

The account above says the outage lasts exactly as long as the re-warm cooldown,
because the rebuild was spent too early and nothing else will retry it. That is
falsifiable: the cooldown is 600s from 02:46:14, so the first *eligible* re-warm
is 02:56:14 and the window should return shortly after the next tick.

Watched live, no intervention:

```
02:56:01  re-warm SUPPRESSED: last attempt 9m ago      <- still inside the cooldown
02:57:01  session COLD → re-warm                       <- NO suppression line: it RAN
02:57:41  WINDOW BACK: Integrated Wallet :: Customer details - Google Chrome
```

Forty seconds after the re-warm was first *allowed* to run, the session was back.

**Measured outage: 02:46:03 → 02:57:41 = 11 min 38 s.** Of which roughly 40
seconds is the rebuild actually taking place and **~11 minutes is waiting for
permission to attempt it.**

That is the cost, and it is now a number rather than a suspicion: the tunnel
cycles on an 8-hour ceiling, so ≈3 times a day, so **≈30 minutes a day of blind
console** — landing squarely on the deposits that were being falsely held.

## What this reframes

Six of the eight defects fixed on 2026-07-28 were consequences of this window,
not independent faults:

- `normalize_layout: IWCS window not found` — 94 runs — is this, seen from the
  entry node of the search graph.
- `assert_on_search_page: screen=None` — 27 runs — is this, seen two nodes later.
- The false `CUSTOMER NOT RESOLVED` holds, including the $253 of settled money
  cleared in `f5e1be3`, were written during these windows.

The classification work already removes the *harm*: a session outage is now an
`error` that stops the drain, not a verdict written against a customer. What
remains is the *duration*.

## Remediation (NOT yet applied — see below)

1. **Do not spend the re-warm while the transport is still settling.** After a
   successful reconnect, poll for the `Integrated Wallet` window first: Citrix
   session reliability may restore it without an IWCS login at all, which costs
   nothing against the lockout budget.
2. **Distinguish a planned rebuild from a retry.** The cooldown should throttle
   re-warms that follow a *failure*, not the one that follows a reconnect we
   chose to perform. Same 2-strike cap, different trigger.
3. **Order the operation**: reconnect → wait for tunnel + client to settle →
   check → only then re-warm.

Deliberately not applied in the same pass as the diagnosis. This is the
money-path keep-alive on a live system, the failure mode is now understood but
the fix changes when an IWCS login is submitted, and getting *that* wrong is what
locked out a shared account on 2026-07-04. It wants a rested decision and a
watched first cycle.

## What the instrumentation cost, and returned

One `if` in `winin_warmkeeper.sh`, added 2026-07-28 22:5x for exactly this
moment:

```bash
if pgrep -x "$C" >/dev/null 2>&1; then
  log "session COLD, client STILL RUNNING (pid ...) — window lost with a live client"
else
  log "session COLD, client GONE — the ICA client exited"
fi
```

Four hours later it answered a question that had survived a week of guessing.
The durable `client.log` added in the same pass has not been exercised yet — the
current client was launched at 22:46, before that change landed — so the next
recovery is the first that will leave a client-side record.
