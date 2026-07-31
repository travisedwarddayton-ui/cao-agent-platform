# Bringing the sidecar up: it was a memory loop, not a credential problem

**2026-07-31 18:45-19:00Z.** The sidecar was 503ing on `/iwcs-full-login` with
"StoreFront login subprocess timeout". It is up now. The chain was closed, not a
list of separate faults.

## The loop

```
a failed re-warm leaves one wfica behind, and nothing reaps it
  -> 17 clients holding 4.10 GiB
  -> the RPA runs from cron, charged to system.slice, which sat at 29.5 GiB of
     its 30 GiB max, 5,514,376 memory.max events, 8.2 GiB in-slice swap.
     The orphans were ~14% of the whole budget.
  -> every subprocess ran starved: StoreFront answers in 4-11s at the network
     layer, and the full Playwright StoreFront login blew the 90s subprocess cap
  -> /iwcs-full-login 503 -> AuthFailureLatch trips -> worker disabled
  -> recover_session.sh (400s cap) survived long enough to render, but flakily,
     and kept submitting IWCS logins
  -> enough failed submissions and IWCS blocked the operator
  -> every failure left another orphan, back to the top
```

The 16 dead clients also owned ~64 windows on `:99` (wfica, Citrix Workspace,
EDialog_popup, Wfica_ErrorOrInfo). That is the stack `locate_fields` had to find
the real login page inside, which is the other half of why it kept failing closed.

## What was done, in order

**1. `ops/reap_orphan_clients.sh`** — the reaper `WFICA_ORPHAN_LEAK_20260731.md`
specified and deliberately did not invent on the spot. The staleness test is one
signal and it is not a heuristic: compare each client's netns against the LIVE
winin-vpn container's. A client whose netns belongs to a container that no longer
exists cannot be talking to the live tunnel. It retired 16 of 17 on the first run
and kept the one live client (`4093185`). Dry-run by default; `--apply` required.
It never touches Xvfb.

```
before: 17 clients, 4.10 GiB, 68 windows, system.slice 29.5/30 GiB
after:   1 client,   85 MB,    4 windows, system.slice 25.9/30 GiB
```

The 4 remaining windows are exactly the right ones: `wfica`, `PR-ST-IWCS`,
`Integrated Wallet :: Login - Google Chrome`, `Citrix Workspace`.

**2. StoreFront timeouts, grounded rather than guessed.** `page.goto` was 20s at
four call sites and the whole `storefront_login` subprocess was capped at 90s.
Measured from inside the netns, StoreFront alone takes 4.4s / 10.8s / 5.4s on
three consecutive plain GETs, before any browser launch, login POST, tile
enumeration or .ica download. `ops/recover_session.sh` gives the same work
`timeout 400` and succeeds through it every time; the sidecar failed at 90. Now
`WININ_SF_GOTO_TIMEOUT_MS` (default 60000) and `WININ_SF_SUBPROC_TIMEOUT_S`
(default 300).

**3. `ops/sidecar_watchdog.sh` now treats a tripped latch as down.**
`AuthFailureLatch.trip()` logs "Worker disabled until winin-worker.service is
restarted" and then 503s every guarded endpoint — but nothing ever restarted it,
because `/healthz` keeps answering 200 and that is all the watchdog looked at. A
guard that demands a restart and has nobody to ask is an outage with a reason
attached.

## Verified

```
/healthz          auth_failure_latch {"tripped": false}
/iwcs-tile-probe  200  storefront_login_ok: true, tile clicked, 2 .ica downloaded
```

Layers 1 and 2 are up: VPN tunnel, StoreFront login as `ATHMOVIL`, PR-ST-IWCS
tile, ICA issued. That is the sidecar working.

## What is still not up

`/iwcs-full-login` now fails differently and further along:

```
503 published tile 'PR-ST-IWCS' did not appear after login
    (wrong operator role, renamed app, or store still loading)
```

The timeout wall is gone. This is a tile-detection race between the full-login
path and the probe path — the probe found the tile and pulled two .ica files
seconds earlier, so the tile is there and the wait in the full-login path is
what needs work.

Beyond that sits the thing none of this reaches: IWCS answered the last real
login with **"Your account is blocked"**, and that needs Carlos in Retail
Terminals Manager → Operators → Unblock. See
`IWCS_ACCOUNT_BLOCKED_20260731.md`.
