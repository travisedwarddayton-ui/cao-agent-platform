#!/usr/bin/env bash
# Freshness alarm for the gmail-ledger sync. Reads the heartbeat the wrapper writes
# each run and classifies:
#   GREEN  - last run recent and ok
#   AMBER  - runs are firing but the last one FAILED (e.g. sidecar down) — the
#            watchdog should be recovering it; investigate if it persists
#   RED    - no heartbeat, or the sync has not run within STALE_MIN (cron/container
#            dead) — the ledger is silently going stale
# Writes $STATE/health.txt (one line) + appends transitions to monitor.log. No
# external notifier is wired yet; this makes the failure observable where you look.
set -uo pipefail
STATE="${GMAIL_LEDGER_STATE:-$HOME/.local/state/gmail-ledger}"
HEARTBEAT="$STATE/heartbeat.json"
STATUS="$STATE/health.txt"
LOG="$STATE/monitor.log"
STALE_MIN="${GMAIL_LEDGER_STALE_MIN:-12}"   # 4 missed 3-min ticks
mkdir -p "$STATE"
stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }
prev="$(cat "$STATUS" 2>/dev/null || echo '')"

emit() {  # $1=status line
  echo "$1" > "$STATUS"
  case "$1" in "${prev%% *}"*) : ;; esac
  [ "${1%% *}" != "${prev%% *}" ] && echo "$(stamp) $1 (was: ${prev:-none})" >> "$LOG"
}

if [ ! -f "$HEARTBEAT" ]; then
  emit "RED no-heartbeat"; exit 1
fi
age=$(( $(date +%s) - $(date -r "$HEARTBEAT" +%s) ))
ok="$(grep -o '"ok":[a-z]*' "$HEARTBEAT" | cut -d: -f2)"
if [ "$age" -gt $(( STALE_MIN * 60 )) ]; then
  emit "RED stale ${age}s ok=${ok:-?}"; exit 1
elif [ "$ok" != "true" ]; then
  emit "AMBER last-sync-failed ${age}s"; exit 0
else
  emit "GREEN ${age}s"; exit 0
fi
