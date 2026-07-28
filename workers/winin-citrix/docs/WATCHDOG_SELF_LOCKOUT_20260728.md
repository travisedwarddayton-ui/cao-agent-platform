# The watchdog locked itself out — 2026-07-28

The app reported "IWCS connection down" for over an hour while every piece of
self-healing was installed, enabled, and doing nothing.

## Symptom

```
app  /api/winin/health   sidecarHealth {ok:false, "sidecar /healthz: fetch failed"}
                         activationBlockers ["Sidecar unreachable"]
infra monitor            GREEN · tunnel_up true · iwcs_window_present true
```

Infrastructure healthy, app blind. The two disagreed because they check different
things and only one of them was right about what mattered.

## Chain of causation

1. **17:31** the warmkeeper fired its pre-emptive branch — 643s left on the 8h
   FortiGate ceiling — and reconnected. It did that correctly:
   `reconnect OK — consecutive-failure count reset`.
2. Reconnecting runs `docker compose up --force-recreate winin-vpn`. **Recreating
   the container destroys its network namespace.**
3. The sidecar does not run *in* that container; it runs on the host,
   `nsenter`'d into the container's netns so its traffic exits via the tunnel.
   After the recreate it was orphaned in a **dead namespace**:

   ```
   sidecar nsenter'd into : /proc/1126447   (destroyed)
   current vpn netns pid  : 2138204
   listening on :8130     : nothing
   ```

4. The sidecar watchdog exists precisely for this and re-reads the VPN pid every
   run, so it *should* have rebound within 60s. It had last acted at **16:39** and
   could not act again.

## Root cause: an inherited file descriptor

```bash
exec 9>"$LOCKDIR/sidecar-watchdog.lock"
flock -n 9 || exit 0
...
sudo -n setsid nsenter ... run_worker.py >> log 2>&1 < /dev/null &   # child
```

The launched sidecar **inherits fd 9** and therefore holds the watchdog's flock for
its entire lifetime. Every subsequent tick hits `flock -n 9 || exit 0` and exits
silently.

Confirmed by looking at who held it:

```
/var/lib/winin-worker/sidecar-watchdog.lock:
   root  1999238  sudo ... run_worker.py     <- the sidecar itself
```

**The watchdog disabled itself at the moment it first succeeded.** That is the
worst shape of failure available: installed, scheduled, logging success, and inert.
Nothing alerts, because nothing errors.

## Fix

Close the descriptor in the child:

```bash
... >> /tmp/winin-agent.log 2>&1 < /dev/null 9>&- &
```

Verified after the fix:

```
healthz http=200 in the CURRENT netns (2138204)
lock holders: none            <- next tick can fire
17:51:01 :8130 /healthz DOWN — relaunching sidecar
17:51:09 sidecar back up
app: sidecarHealth {ok:true, sessionState:"warm"} · wininLive true
```

## What this says

- **The two healing mechanisms fight by design.** The warmkeeper heals the tunnel
  by recreating the container; that recreate breaks the sidecar. The watchdog is
  what makes the pair safe, so a silently-disabled watchdog turns a routine 8h
  cycle into an hour-long outage. Their interaction is the load-bearing part, not
  either one alone.
- **An `exec N>lock` + background child is a trap**, and it is the same family as
  the `pkill -f` self-match already documented in this script: a pattern that
  matches the caller's own command line. Both were hit in one session — I killed
  my own shell with `pkill -f 'run_worker.py'` while investigating this.
- **"Installed and enabled" is not "working".** The only evidence that counts is a
  log line showing it acted, or a deliberate test that breaks the thing and watches
  it come back.

## Follow-up worth doing

The recovery gap is up to 60s of cron latency after every ceiling cycle. The
warmkeeper already knows it just recreated the container, so it could relaunch the
sidecar directly instead of leaving it to the next watchdog tick. Not done here —
the watchdog is the safety net and it should stay the thing that proves the
system converges on its own.
