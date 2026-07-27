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

# 2. keep the in-container sync script IDENTICAL to the repo.
#
# This used to copy only when the file was MISSING, which meant editing the repo
# never deployed: the container kept running whatever version it happened to have,
# indefinitely, with no signal. Found 2026-07-27 when a drop-accounting change was
# committed, ran, and had no effect -- the same "running code is not the committed
# code" failure the golden check exists to catch, in a path the golden check does
# not see. Compare content, not presence.
NEED_COPY=0
if ! $DOCKER exec "$CONTAINER" test -f "$MJS_DST" 2>/dev/null; then
  NEED_COPY=1
  echo "$(stamp) $MJS_DST missing in container — restoring from repo" >> "$LOG"
else
  SRC_SUM="$(md5sum < "$MJS_SRC" | cut -d' ' -f1)"
  DST_SUM="$($DOCKER exec "$CONTAINER" md5sum < /dev/null "$MJS_DST" 2>/dev/null | cut -d' ' -f1)"
  if [ "$SRC_SUM" != "$DST_SUM" ]; then
    NEED_COPY=1
    echo "$(stamp) $MJS_DST differs from repo ($DST_SUM != $SRC_SUM) — redeploying" >> "$LOG"
  fi
fi
if [ "$NEED_COPY" = "1" ]; then
  $DOCKER cp "$MJS_SRC" "$CONTAINER:$MJS_DST" 2>>"$LOG" || { hb false '"mjs_deploy_failed"'; exit 1; }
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
