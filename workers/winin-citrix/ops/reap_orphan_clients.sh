#!/usr/bin/env bash
# Reap orphaned Citrix clients. The reaper WFICA_ORPHAN_LEAK_20260731.md said was
# needed and deliberately did not invent on the spot.
#
# WHY THIS IS THE FIRST STEP IN BRINGING THE SIDECAR UP
# ─────────────────────────────────────────────────────
# Measured 2026-07-31 18:45Z, and it is a closed loop, not a list of symptoms:
#
#   every failed re-warm leaves one wfica behind and nothing reaps it
#     -> 17 clients holding 4.10 GiB
#     -> the RPA runs from cron, so it is charged to system.slice, which sat at
#        29.5 GiB of its 30 GiB max with 5,514,376 memory.max events and 8.2 GiB
#        of in-slice swap. The orphans are ~14% of that entire budget.
#     -> every subprocess runs starved. StoreFront answers in 8.9s at the network
#        layer and the full Playwright StoreFront login blows the 90s subprocess
#        cap, so /iwcs-full-login 503s and trips the auth_failure_latch.
#     -> recover_session.sh (400s cap) survives long enough to render, but flakily,
#        and it kept submitting IWCS logins
#     -> enough failed submissions and IWCS blocked the operator
#     -> each failure leaves another orphan, back to the top.
#
# The 16 dead clients also own ~64 windows on :99 (wfica, Citrix Workspace,
# EDialog_popup, Wfica_ErrorOrInfo). That is the window stack the login-field
# locator has to pick the real login page out of, which is the other half of why
# `locate_fields` kept failing closed.
#
# THE STALENESS TEST
# ──────────────────
# One signal, and it is not a heuristic: compare each client's network namespace
# against the LIVE winin-vpn container's. A client whose netns belongs to a VPN
# container that no longer exists cannot be talking to the live tunnel — it is
# dead by definition, whatever its window list still shows. This is the fourth
# bullet of the criteria in WFICA_ORPHAN_LEAK_20260731.md, and on its own it
# retired 16 of 17 on the first run.
#
# WHAT THIS WILL NOT DO
# ─────────────────────
#   • It never touches Xvfb. Killing :99 destroys the session and the rebuild can
#     fail (XVFB_KILL_DESTROYS_SESSION_20260728.md). Clients are disposable; the
#     display is not.
#   • It never kills a client in the LIVE netns, even an idle-looking one.
#   • It is dry-run by default. `--apply` is required to signal anything.
set -uo pipefail

APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1
CLIENT=$(printf 'wf''ica')          # split so our own cmdline never matches
log(){ echo "$(date '+%F %T') reap: $*"; }

VP=$(sudo -n docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1 2>/dev/null)
if [ -z "$VP" ] || [ "$VP" = "0" ]; then
  log "REFUSING: winin-vpn container is not running, so there is no live netns to compare against."
  log "Without that reference every client looks stale and this would reap the live one too."
  exit 1
fi
LIVE=$(sudo -n readlink "/proc/$VP/ns/net" 2>/dev/null)
[ -n "$LIVE" ] || { log "REFUSING: could not read the live netns from /proc/$VP/ns/net"; exit 1; }
log "live winin-vpn netns: $LIVE (container pid $VP)"

stale=(); kept=(); freed=0
for p in $(pgrep -x "$CLIENT" 2>/dev/null); do
  ns=$(sudo -n readlink "/proc/$p/ns/net" 2>/dev/null) || continue
  rss=$(awk '/VmRSS/{print $2}' "/proc/$p/status" 2>/dev/null || echo 0)
  if [ "$ns" = "$LIVE" ]; then
    kept+=("$p"); log "KEEP  pid=$p  live netns  rss=$((rss/1024))MB"
  else
    stale+=("$p"); freed=$((freed + rss))
    log "STALE pid=$p  netns=$ns (container gone)  rss=$((rss/1024))MB"
  fi
done

log "summary: ${#stale[@]} stale, ${#kept[@]} live, $((freed/1024))MB reclaimable"
[ "${#stale[@]}" -eq 0 ] && { log "nothing to do"; exit 0; }

if [ "$APPLY" -ne 1 ]; then
  log "DRY RUN — re-run with --apply to reap. Nothing was signalled."
  exit 0
fi

# TERM first: the client gets its chance to tear down its own X resources, which
# is what actually clears the windows off :99. KILL only what refuses.
for p in "${stale[@]}"; do sudo -n kill -TERM "$p" 2>/dev/null && log "TERM $p"; done
sleep 8
for p in "${stale[@]}"; do
  if kill -0 "$p" 2>/dev/null; then sudo -n kill -KILL "$p" 2>/dev/null && log "KILL $p (ignored TERM)"; fi
done
sleep 2

# The launching `sudo`/`nsenter` wrappers are reparented to pid 1 and outlive the
# client they wrapped. Reap only wrappers whose client is now gone.
for w in $(pgrep -af "nsenter --net=/proc/" 2>/dev/null | awk '{print $1}'); do
  pgrep -P "$w" >/dev/null 2>&1 || { sudo -n kill -TERM "$w" 2>/dev/null && log "TERM wrapper $w (no child left)"; }
done

remaining=$(pgrep -xc "$CLIENT" 2>/dev/null || echo 0)
windows=$(DISPLAY="${WININ_DISPLAY:-:99}" xdotool search --name '.' 2>/dev/null | wc -l)
log "done: $remaining client(s) remain, $windows window(s) on the display"
