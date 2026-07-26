#!/usr/bin/env bash
# Every 3 min (host cron): Gmail -> lakehouse sportsbook_emails sync, run INSIDE
# the agents container (the Gmail OAuth client + compiled parser live there).
# Insert-only + idempotent with a 2-day overlap window, so a skipped or failed run
# self-heals on the next tick — no email is ever permanently missed.
#
# Durability hardening:
#   - flock so runs never pile up;
#   - verifies the container is up (clear log line if not);
#   - SELF-REPAIRS the in-container sync script from the repo if the volume lost it
#     (survives a `docker compose down -v` / fresh deploy with no image rebuild);
#   - writes a heartbeat the freshness monitor reads;
#   - persistent log (survives reboot, unlike /tmp).
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
CONTAINER="${WININ_AGENTS_CONTAINER:-cao-agent-platform-agents-1}"
MJS_SRC="$DIR/gmail_ledger_sync.mjs"
MJS_DST="/app/tokens/gmail_ledger_sync.mjs"
STATE="${GMAIL_LEDGER_STATE:-$HOME/.local/state/gmail-ledger}"
HEARTBEAT="$STATE/heartbeat.json"
LOG="$STATE/sync.log"
mkdir -p "$STATE"
stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }
DOCKER="sudo -n docker"
hb() { printf '{"at":"%s","ok":%s,"detail":%s}\n' "$(stamp)" "$1" "$2" > "$HEARTBEAT"; }

exec 9>/tmp/gmail-ledger-sync.lock
flock -n 9 || exit 0   # previous run still going — skip this tick

# 1. container up?
if ! $DOCKER inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
  echo "$(stamp) container $CONTAINER not running — skipping" >> "$LOG"
  hb false '"container_down"'
  exit 1
fi

# 2. self-repair the in-container sync script if the volume lost it
if ! $DOCKER exec "$CONTAINER" test -f "$MJS_DST" 2>/dev/null; then
  echo "$(stamp) $MJS_DST missing in container — restoring from repo" >> "$LOG"
  $DOCKER cp "$MJS_SRC" "$CONTAINER:$MJS_DST" 2>>"$LOG" || { hb false '"mjs_restore_failed"'; exit 1; }
fi

# 3. run the sync; stdout = one JSON summary line, stderr -> log
OUT="$($DOCKER exec "$CONTAINER" node "$MJS_DST" 2>>"$LOG")"; RC=$?
LAST="$(printf '%s' "$OUT" | tail -1)"
echo "$(stamp) rc=$RC $LAST" >> "$LOG"
if [ "$RC" -eq 0 ] && printf '%s' "$LAST" | grep -q '^{'; then
  hb true "$LAST"
else
  hb false "\"sync_rc_$RC\""
fi
exit "$RC"
