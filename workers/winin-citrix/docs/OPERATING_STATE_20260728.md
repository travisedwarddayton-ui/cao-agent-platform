# Winin operating state — 2026-07-28

Written after the first two real reconciliations. This is the state the system was
deliberately left in, and why each piece is the way it is.

## What happened

Two ATH-Móvil deposits were posted into IWCS by the RPA and reconciled end to end.

| customer | phone | amount | journal | balance | reconciled_ref |
|---|---|---|---|---|---|
| Carlos Zayas | 7873875436 | $5.00 | 98032 | 0.00 → 5.00 | `7873875436:963459511` |
| Johnny Cancel | 9393089517 | $2.00 | 98033 | 0.00 → 2.00 | `9393089517:2784715432` |

`finance-today: total 2 · done 2 · outstanding 0 · needs_review 0`

Full narrative of the four fail-closed attempts that preceded the first one is in
`FIRST_RECONCILIATION.md`. Do not skip it — three of those failures were
conditions that **cannot be observed while the system is disarmed**.

## Money posture: DISARMED

```
.env:51            WININ_EXECUTE_ENABLED=false
running sidecar    execute_enabled = False
```

Both must be checked. **Disarming the file does not disarm a running process** —
the sidecar loads config at startup and keeps it until it exits, and uvicorn's
graceful shutdown means a dying ARMED process can still answer requests while it
drains. Observed on 2026-07-28: health reported `execute_enabled: true` from a
draining process seconds after the file had been set false.

To arm: set the flag, restart the sidecar, confirm `/healthz` reports true, post,
then disarm and confirm BOTH again. Wrap it in an EXIT trap so an error cannot
leave it armed.

The write window (8PM–6AM PR) is now enforced in `/deposit` itself, not just in
the cron pipeline, so it binds every caller including the agents container.

## Keeping it alive

Travis, 2026-07-28: *"make sure sidecar never goes down. Keep the IWCS connection
alive."*

| layer | mechanism | cadence | guard |
|---|---|---|---|
| sidecar `:8130` | `ops/sidecar_watchdog.sh` | 1 min + `@reboot` | flock; waits for graceful drain before rebinding |
| IWCS session | `ops/winin_warmkeeper.sh` branch 3 | 1 min | 10 min re-warm cooldown |
| VPN tunnel | `ops/winin_warmkeeper.sh` branches 1–2 | 1 min | 30 min cooldown, **max 2 consecutive failures**, then stops |
| observation | `ops/run_monitor.sh` | 5 min | read-only by hard requirement |

### The reconnect guards are not optional

Auto-reconnect was previously a human-only decision. Rapid connect churn on
2026-07-04 poisoned the shared `cdevarona` FortiGate account into an
authenticate-but-won't-finalise state that did not self-heal for hours, and a
failed connect counts against login-attempt-limit on an account **Carlos also
uses**. Locking him out is worse than a cold session.

The warmkeeper may now reconnect unattended because the 8h FortiGate ceiling makes
a reconnect unavoidable if the session is to survive. The churn that policy could
cause is therefore bounded in code — cooldown plus a **2 consecutive-failure cap**
— rather than left to good behaviour.

The cap counts CONSECUTIVE FAILURES, not attempts per day, and that distinction is
load-bearing. The ceiling is a hard 8h, so staying up 24/7 needs roughly THREE
reconnects a day for normal cycling; a flat daily cap of 2 would cap SUCCESS, not
risk, and guarantee a cold session every day. Lockout comes from hammering a
gateway that is refusing us, so that is what is counted. A reconnect that works
resets the counter; two that fail back to back stop and ask for a human. A minute-cadence cron with an unbounded retry is exactly the
mechanism that reproduces the 07-04 lockout at scale, overnight, unattended.

The same reasoning applies to `rewarm()`: it submits an IWCS login, and that
account has a **two-strike lockout**. It carries its own 10-minute cooldown.

If the cap is hit the log says `NEEDS A HUMAN` and the system stops trying. That
is the intended terminal state, not a bug.

## Known-good steady state

```
monitor          GREEN · tunnel_up true · iwcs_window_present true
tunnel budget    ~6h remaining of the 8h FortiGate ceiling
session          warm, normalized 1920x1080
sidecar          up, execute_enabled false
crons            monitor 5m · ledger sync 3m · reconcile 3m · watchdog 1m · warmkeeper 1m
```

`iwcs_window_present` is the one that matters most and is the newest: the monitor
used to report GREEN whenever the network path was healthy, which is not the same
claim as "the RPA can work". It caught a dead window 20 minutes before the tunnel
itself died on 2026-07-28 01:35Z.

## Open, deliberately

- **IWCS rejection wording has never been observed** (306 call frames, 173
  walkthrough states, 377 transcript segments — no example). A refusal is
  detected arithmetically via `no_effect` (balance unchanged), not from banner
  text. The first real refusal will be captured automatically.
- **Sender name ≠ account holder.** Johnny Cancel resolved as
  `Johnny Alexander Cancel`, and the calibrated name region truncated it to
  `Johnny Alexz` — readable only by widening the read. Where the first names
  genuinely differ (e.g. `Omar Landor` vs `Yadiel Landor Torres`) the gate refuses
  and holds. Whether such deposits should be credited is a business decision.
- **226 unreconciled historical emails** exist for Johnny Cancel alone, going back
  to January. These are backlog, NOT work to post. `_stale_deposit` forces
  pre-today items to sync-only; do not defeat that.
