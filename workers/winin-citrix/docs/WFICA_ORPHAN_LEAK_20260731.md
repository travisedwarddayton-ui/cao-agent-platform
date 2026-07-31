# The Citrix clients never go away

**2026-07-31 18:05 CEST.** Found while diagnosing a separate problem (the GNOME
desktop on this box dying roughly once a day). The winin RPA is orphaning one
`wfica` process every four to eight hours and never reaping any of them.

`WHY_THE_IWCS_SESSION_DROPS_20260729.md` already named pid `3143645` as a client
that stayed alive after its window was lost. That was not a one off. **That same
pid is still resident three days later**, and thirteen more have joined it.

## What is on the box right now

Fourteen `wfica` instances, each with a `sudo` parent that has been reparented to
pid 1, meaning the launching shell is long gone. Total resident set **3.72 GiB**.

| started | client pid | RSS |
|---|---|---|
| Jul 28 22:46:51 | 3143645 | 481 MB |
| Jul 29 02:57:27 | 3735219 | 479 MB |
| Jul 29 12:24:26 | 749023 | 17 MB |
| Jul 29 20:31:41 | 1849911 | 478 MB |
| Jul 30 00:49:28 | 2406191 | 475 MB |
| Jul 30 03:24:37 | 2730841 | 480 MB |
| Jul 30 14:28:28 | 4168323 | 430 MB |
| Jul 30 22:09:36 | 1067356 | 297 MB |
| Jul 31 04:33:20 | 1906867 | 298 MB |
| Jul 31 04:52:40 | 1950421 | 35 MB |
| Jul 31 06:04:44 | 2113322 | 263 MB |
| Jul 31 07:53:43 | 2357427 | 263 MB |
| Jul 31 16:17:41 | 3582234 | 113 MB |
| Jul 31 17:58:03 | 3838785 | 68 MB |

Pid `3143645` is the one from the 07-29 death record. It has been holding 481 MB
for three days with no window.

## The rate is increasing

One orphan every eight hours on Jul 29, every six on Jul 30, and **six already on
Jul 31**. At the current rate this adds roughly 1.5 GiB per day and nothing takes
it back.

Independently, `/var/log/apport.log` recorded **33 `wfica` SIGABRT (signal 6)
crash events on Jul 31 alone**, all collapsed into a single crash report because
apport deduplicates. Overnight the rate was about one per hour. During the
working day it reached seven or eight per hour. So the client is both crashing
and leaking, and the crash count is invisible unless you read the apport log
directly, because only the first one ever produces a report.

## Why this matters beyond the wasted RAM

These processes are charged to `system.slice/cron.service`, because the RPA is
launched from cron. `system.slice` carries `MemoryHigh=30G` and a
`MemorySwapMax` ceiling. On 2026-07-31 that slice was measured sitting at 28 GiB
of its 30 GiB budget with its swap allocation completely exhausted, refusing
59,301 swap-out attempts. **3.72 GiB of that budget, roughly one eighth, is dead
Citrix clients.** Every orphan makes the throttling on the live money path
tighter.

## Not reaped, on purpose

Nothing was killed. Three reasons, in order:

1. Killing a live IWCS session is a documented hard failure on this box. See
   `XVFB_KILL_DESTROYS_SESSION_20260728.md`.
2. There is no as built reaper in `workers/winin-citrix/ops/`. Inventing one
   against a live money path is exactly the wrong move.
3. At the time of writing the monitor reported a live session with
   `EXPIRY_WARNING: FortiGate will force drop this session in ~32 min` and
   `iwcs_window_present: true`. The newest client (17:58) is almost certainly
   that session.

## What a reaper needs to establish

A stale client is one where **all** of the following hold. Any single signal is
not enough.

* `ppid == 1`, so the launching shell is gone.
* Its `-reconnect <id>` token does not match the session id the monitor currently
  reports.
* No `Citrix Workspace` or `Integrated Wallet` window on `:99` maps to it.
* Its netns target (`--net=/proc/<pid>/ns/net`) points at a VPN container that is
  no longer the running one. Several of the orphans reference container pids that
  no longer exist.

Anything older than the current `tunnel_age_s` window cannot be the live session
by definition, which alone retires the eight clients from Jul 28 to Jul 30.

Run it inside the 8PM to 6AM PR test window, never during the day.

## Tracking until then

`/usr/local/bin/freeze-forensics.sh` (installed 2026-07-31, driven by
`/etc/cron.d/freeze-forensics`) now samples the orphan count and total RSS every
fifteen seconds into `/var/log/freeze-forensics.log` as `wfica=N/NNNMB`. That
gives a growth curve without anyone having to remember to check.
