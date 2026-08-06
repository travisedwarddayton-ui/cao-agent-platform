#!/usr/bin/env bash
# Reap LEAKED Citrix clients. Connection hygiene only; moves no money, drives no RPA.
#
# WHY THIS EXISTS
# Every re-warm launches a client. A launch that errors leaves its client resident
# behind a Wfica_ErrorOrInfo/EDialog_popup dialog instead of exiting, and nothing
# ever collects it. On 2026-08-06 21 of them had accumulated holding 7,639 MB. That
# is 38% of the 20 GiB MemoryHigh on user.slice, and it was a direct contributor to
# the 22:17 desktop freeze: the slice hit its ceiling, swap-out was refused at the
# 12 GiB MemorySwapMax, and the kernel fell into a file-page refault storm that
# peaked at 38.7M refaults per 15s with the session stalled ~89% of wall clock.
# earlyoom could not help (global MemAvailable was 17.6 GiB, nowhere near its 10%
# trigger) and MemoryMax was removed on 2026-07-31, so nothing broke the loop and
# the box needed a hard reset.
#
# WHY IT IS NOT `pkill -x wfica`
# That was the old winin_warmkeeper.sh body and it caused an hour-long outage on
# 2026-07-28 by killing the live console. The live client cannot be identified by
# inspection: it does not set _NET_WM_PID (verified 2026-08-06 -- xdotool
# getwindowpid on the live Integrated Wallet window returns empty), all clients
# share one cmdline, and setsid gives each its own session so there is no ancestry
# back to a launcher. So recover_session.sh RECORDS the live pid at launch and this
# script trusts only that record.
#
# FAIL CLOSED. Every uncertain path reaps NOTHING. Leaking memory is recoverable;
# killing the live IWCS session is a money-path outage.
set -uo pipefail

BASE=/mnt/projects/dev/cao-agent-platform/workers/winin-citrix
MON=/var/lib/winin-worker/monitor
LIVEF="$MON/.live_client"
LOG="$MON/reap.log"
DISP="${WININ_DISPLAY:-:99}"
CLIENT=$(printf 'wf''ica')            # split so our own cmdline never self-matches
MIN_AGE_S="${WININ_REAP_MIN_AGE_S:-900}"   # never touch anything younger than 15m
GRACE_S="${WININ_REAP_GRACE_S:-10}"
DRY="${WININ_REAP_DRY_RUN:-0}"

mkdir -p "$MON"
log(){ echo "$(date '+%F %T') reap: $*" >> "$LOG"; }

exec 9>"$MON/.reap.lock"; flock -n 9 || exit 0

# GATE 1 - never run while a recovery is in flight. A client launched seconds ago
# has not been recorded yet, and reaping mid-launch would kill the session being
# built. We only PROBE the lock; taking it would block the real recovery.
if [ -e "$MON/.recover.lock" ]; then
  if ! flock -n 8 8>>"$MON/.recover.lock" 2>/dev/null; then
    log "SKIP: recovery in flight"; exit 0
  fi
  exec 8>&-
fi

mapfile -t ALL < <(pgrep -x "$CLIENT" 2>/dev/null)
[ "${#ALL[@]}" -gt 0 ] || exit 0

# GATE 2 - a warm session must be on screen. If the session is down, every client
# is arguably garbage, but "session down" is also exactly the state a recovery is
# about to fix, and the cost of being wrong is an outage. Leave it to recovery.
warm_title=$(DISPLAY="$DISP" xdotool search --name 'Integrated Wallet' getwindowname %@ 2>/dev/null | head -1)
if [ -z "$warm_title" ]; then
  log "SKIP: no Integrated Wallet window (${#ALL[@]} client(s) present, none reaped)"
  exit 0
fi

# GATE 3 - resolve the live client from the launch record and VERIFY it, rather
# than trusting a stale file. A pid can be recycled onto an unrelated process.
LIVE_PID=""; LIVE_PGID=""
if [ -r "$LIVEF" ]; then
  read -r p g _ < "$LIVEF"
  if [ -n "${p:-}" ] && [ -d "/proc/$p" ] && [ "$(cat /proc/$p/comm 2>/dev/null)" = "$CLIENT" ]; then
    LIVE_PID="$p"
    LIVE_PGID="$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')"
    [ -n "$LIVE_PGID" ] || LIVE_PGID="$g"
  fi
fi

# Self-heal: exactly one client and a warm window means that one IS the session,
# whatever the record says. This is the only inference allowed, and it is safe
# because reaping is then a no-op by construction (nothing else to reap).
if [ -z "$LIVE_PID" ] && [ "${#ALL[@]}" -eq 1 ]; then
  LIVE_PID="${ALL[0]}"
  LIVE_PGID="$(ps -o pgid= -p "$LIVE_PID" 2>/dev/null | tr -d ' ')"
  printf '%s %s %s\n' "$LIVE_PID" "$LIVE_PGID" "$(date +%s)" > "$LIVEF"
  log "adopted sole client pid=$LIVE_PID as live (record was missing/stale)"
fi

if [ -z "$LIVE_PID" ]; then
  log "SKIP FAIL-CLOSED: cannot identify live client among ${#ALL[@]}; reaped nothing"
  exit 0
fi

now=$(date +%s); reaped=0; freed=0
for pid in "${ALL[@]}"; do
  [ "$pid" = "$LIVE_PID" ] && continue
  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
  [ -n "$pgid" ] || continue
  # GATE 4 - never kill the live process group, even via a sibling pid.
  [ -n "$LIVE_PGID" ] && [ "$pgid" = "$LIVE_PGID" ] && continue
  # GATE 5 - age. A client mid-launch has not been recorded yet; 15m of grace
  # means we can never race one. Leaks live for hours, so nothing is missed.
  age="$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')"
  [ -n "$age" ] && [ "$age" -ge "$MIN_AGE_S" ] 2>/dev/null || continue

  rss="$(ps -o rss= -p "$pid" 2>/dev/null | tr -d ' ')"; rss=$(( ${rss:-0} / 1024 ))
  if [ "$DRY" = "1" ]; then
    log "DRY-RUN would reap pid=$pid pgid=$pgid age=${age}s rss=${rss}MB"; continue
  fi
  kill -TERM -- "-$pgid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  reaped=$(( reaped + 1 )); freed=$(( freed + rss ))
  log "TERM pid=$pid pgid=$pgid age=${age}s rss=${rss}MB"
done

if [ "$reaped" -gt 0 ] && [ "$DRY" != "1" ]; then
  sleep "$GRACE_S"
  for pid in "${ALL[@]}"; do
    [ "$pid" = "$LIVE_PID" ] && continue
    [ -d "/proc/$pid" ] || continue
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    [ -n "$pgid" ] && [ "$pgid" = "${LIVE_PGID:-}" ] && continue
    kill -KILL -- "-$pgid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
    log "KILL (survived TERM) pid=$pid pgid=$pgid"
  done
fi

# Orphaned sudo wrappers: the launcher is reparented to pid 1 and outlives its
# client. Harmless in size but they accumulate one per launch forever. Only ever
# touched when the wrapper has NO client left underneath it.
for w in $(pgrep -f "setsid nsenter .*ICAClient/$CLIENT" 2>/dev/null); do
  [ "$w" = "$$" ] && continue
  [ -n "$(pgrep -P "$w" -x "$CLIENT" 2>/dev/null)" ] && continue
  wage="$(ps -o etimes= -p "$w" 2>/dev/null | tr -d ' ')"
  [ -n "$wage" ] && [ "$wage" -ge "$MIN_AGE_S" ] 2>/dev/null || continue
  [ "$DRY" = "1" ] && { log "DRY-RUN would reap orphan wrapper pid=$w"; continue; }
  kill -TERM "$w" 2>/dev/null && log "TERM orphan wrapper pid=$w age=${wage}s"
done

[ "$reaped" -gt 0 ] && log "reaped $reaped stale client(s), ~${freed}MB, live pid=$LIVE_PID untouched"
exit 0
