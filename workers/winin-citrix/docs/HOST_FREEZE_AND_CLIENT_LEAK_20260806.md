# Host freeze 2026-08-06 22:17, and the two winin faults behind it

Hard reset at 22:25. Desktop unusable from 22:17:01 to 22:23:17 (6m16s), no
recovery path. Evidence: `/var/log/freeze-forensics.log`, `journalctl -b -1`.

## It was not out of memory

MemAvailable held at 17.6 to 18.0 GiB on a 60.44 GiB box for the whole freeze.
Nothing was OOM killed. The box froze against a cgroup ceiling with 18 GiB free.

`/etc/systemd/system/user.slice.d/50-oom-hardening.conf` sets `MemoryHigh=20G`
and `MemorySwapMax=12G`. At 22:17 the desktop session reached both at once.

| time | user.slice | swap | swap refusals /15s | refaults /15s | mem stall /15s | shell |
|---|---|---|---|---|---|---|
| 22:16:46 | 18G | 7G | 0 | 18 | 0 ms | S |
| 22:17:01 | 20G | 9G | 0 | 190,974 | 1,698 ms | S |
| 22:18:16 | 20G | 11G | 53,199 | 36,191,065 | 3,976 ms | D |
| 22:18:46 | 19G | 11G | 15,398 | 38,762,488 | 5,743 ms | D |
| 22:21:31 | 20G | 11G | 1,364 | 20,236,382 | 13,060 ms | D |
| 22:23:17 | 20G | 11G | 2,941 | 18,032,017 | 13,310 ms | D |

Mechanism: swap usage reached `MemorySwapMax`, so swap-out started being refused.
A refused swap-out frees nothing, so the only reclaim left was dropping
file-backed pages, which are the executable text and mmap'd data the running
processes needed immediately. They were evicted and re-read continuously.
13,310 ms of stall inside a 15,000 ms window is 89% of wall clock.

Nothing could break the loop:

* earlyoom triggers on 10% global MemAvailable. Global was ~30%. It correctly
  never fired. It cannot see inside a cgroup.
* `MemoryMax` was deliberately removed from this slice on 2026-07-31, so there
  was no cgroup OOM kill either. `MemoryHigh` alone throttles forever and never
  kills anything.

The 2026-07-31 note in that same drop-in predicted this exact mechanism. Raising
`MemorySwapMax` from 6G to 12G reduced the frequency but did not remove the
ceiling. Refault storm samples per day since the log began: Aug 3 = 4,
Aug 4 = 1, Aug 5 = 13, Aug 6 = 22. It was getting worse, not better.

Trigger was langly image generation plus the beta app build. VRAM free jumped
632 MiB to 22,548 MiB at 22:16:16 then reloaded over the next minute while
user.slice climbed 17G to 20G.

## Fault 1: leaked Citrix clients, 7,639 MB

21 orphaned clients were resident at freeze time, 38% of the entire 20 GiB
user.slice budget. A launch that errors leaves its client resident behind a
`Wfica_ErrorOrInfo` / `EDialog_popup` dialog instead of exiting, and nothing ever
collected them. `freeze-forensics.sh` had been tracking the count for days
without anything acting on it.

Fixed by `ops/reap_stale_clients.sh` (cron, every 10 minutes).

The hard part is identifying the live client. It cannot be done by inspection:

* the Integrated Wallet window has no `_NET_WM_PID` (verified 2026-08-06 against
  a live session, `xdotool getwindowpid` returns empty)
* every client shares one cmdline
* `setsid` gives each launch its own session, so there is no ancestry path back
  to a launcher

This is why the old `winin_warmkeeper.sh` body used a blanket
`pkill -9 -x wfica` and took the console down for an hour on 2026-07-28.

So `recover_session.sh` now records the live pid and pgid to
`$MON/.live_client` at launch, and the reaper trusts only that record. Five
gates, all fail closed:

1. skip while a recovery is in flight, since a new client is not recorded yet
2. skip unless a warm Integrated Wallet window is on :99
3. verify the recorded pid is alive and its `comm` is the client
4. never kill the live pid or anything sharing the live process group
5. never kill anything younger than 15 minutes, so a launch cannot be raced

Anything ambiguous reaps nothing. Leaked memory is recoverable, a killed IWCS
session is a money path outage.

Verified against live session pid 74992: with the age gate forced fully open the
live client was still excluded, a planted stale process in its own pgid was
TERMed, and the session survived.

## Fault 2: the reboot broke session recovery, and it blamed StoreFront

After the reset nothing could re-warm. `recover_session.sh` reported
`no .ica captured -- StoreFront problem` on every attempt.

StoreFront was fine. `ops/capture_ica.py` wrote to
`/tmp/winin-ops/winin_launch.ica` with no `mkdir`, and the reboot cleared `/tmp`.
The log shows a clean login, 2 tiles enumerated and 1390 valid `.ica` bytes in
hand, then `FileNotFoundError` on the write.

The misattribution is the expensive part. That false failure burns one of the two
IWCS re-warm strikes and starts a 600s cooldown against a store that was never at
fault. Downstream:

```
/tmp/winin-ops missing
  -> capture_ica.py FileNotFoundError
    -> recover_session.sh "no .ica captured -- StoreFront problem", exit 1
      -> session COLD, monitor DEGRADED
        -> run_reconcile.sh gate 1 (overall == GREEN) fails
          -> "SKIP: session not warm" every 3 minutes, deposits outstanding
```

Fixed with `os.makedirs(exist_ok=True)` so the capture self heals regardless of
who calls it or what cleared `/tmp`. Same reasoning that already moved
`client.log` and the locks out of `/tmp`. The `.ica` path was simply missed.

## Host fix applied 2026-08-06 23:0x

The brief was max RAM availability and stability, so the ceilings were loosened
rather than re-tuned, and the killer was left to earlyoom.

| | before | after |
|---|---|---|
| `user.slice` MemoryHigh | 20 GiB | 44 GiB |
| `user.slice` MemorySwapMax | 12 GiB | 32 GiB |
| `/swap.img` | 8 GiB, 0 B used | 32 GiB |
| total swap | 32 GiB | 56 GiB |

The zram correction is the substantive part. The 2026-07-31 note assumed
overflow past zram "lands on the unused 8G /swap.img". It could not: swap in use
at freeze was 27.9 GiB against a 24.2 GiB zram device, so zram was effectively
full and only ~3.7 GiB ever reached disk. **zram does not free RAM, it
compresses pages in place**, so roughly 24 GiB of "swapped out" data was still
occupying 10 to 12 GiB of physical RAM. Past a full zram a reclaimed page had
nowhere to go, which is why MemAvailable flatlined at 17.6 to 18.0 GiB for six
minutes regardless of how hard the kernel reclaimed. Real disk swap is the only
swap on this box that returns RAM, and there was 8 GiB of it.

Applied by editing `50-oom-hardening.conf` (persistent, `.bak-2026-08-06` kept)
and writing `memory.high` / `memory.swap.max` directly into the live cgroup.
Deliberately NOT via `systemctl daemon-reload`, which revokes `--gpus` from
running containers. Verified afterwards: container uptimes unchanged, vLLM still
holding the card.

`MemoryHigh` throttles rather than caps, so 44 + 30 intentionally exceeds the
60.44 GiB MemTotal. Global exhaustion stays earlyoom's job: enabled at boot,
fires at 10%/5% MemAvailable, `--avoid` already covers gnome-shell, Xorg, Xvfb,
wfica and dockerd while `--prefer` targets browsers first. That is the correct
killer for this box.

`systemd-oomd` was NOT armed. It is currently `active` but `disabled`, with no
`ManagedOOM` properties anywhere, so `oomctl` shows it watching only
`user@1000.service` at 269.7 MB while the real weight sits in `session-c4.scope`.
Pointing it at `user-1000.slice` would make `session-c4.scope` a kill candidate,
and that scope IS the desktop session. It is a viable future layer, but only
after measuring under load which cgroup actually carries the weight. Arming a
PSI killer that might select the desktop was not worth it while earlyoom already
covers the runaway case.
