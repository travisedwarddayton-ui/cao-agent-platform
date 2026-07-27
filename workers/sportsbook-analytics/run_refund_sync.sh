#!/usr/bin/env bash
# ATH refund ingest. Low cadence on purpose: ~24 refunds per 90 days, so this is
# about never MISSING one, not about latency. A refund only matters before its
# deposit gets posted, and posting is gated to the 8PM-6AM window, so hourly is
# ample headroom.
#
# Mirrors run_gmail_ledger_sync.sh: flock so runs never pile up, and the
# in-container script is kept byte-identical to the repo by CONTENT, not by
# presence -- the presence-only check is exactly how a stale fetcher ran for days
# with repo edits never deploying (found 2026-07-27).
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
CONTAINER="${WININ_AGENTS_CONTAINER:-cao-agent-platform-agents-1}"
SRC="$DIR/refund_sync.mjs"
DST="/app/tokens/refund_sync.mjs"
STATE="${GMAIL_LEDGER_STATE:-$HOME/.local/state/gmail-ledger}"
LOG="$STATE/refund-sync.log"
HEARTBEAT="$STATE/refund-heartbeat.json"
mkdir -p "$STATE"
stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }
DOCKER="sudo -n docker"
hb() { printf '{"at":"%s","ok":%s,"detail":%s}\n' "$(stamp)" "$1" "$2" > "$HEARTBEAT"; }

exec 9>"$STATE/.refund-sync.lock"
flock -n 9 || exit 0

if ! $DOCKER inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
  echo "$(stamp) container down — skipping" >> "$LOG"; hb false '"container_down"'; exit 0
fi

SRC_SUM="$(md5sum < "$SRC" | cut -d' ' -f1)"
DST_SUM="$($DOCKER exec "$CONTAINER" md5sum "$DST" 2>/dev/null | cut -d' ' -f1)"
if [ "$SRC_SUM" != "$DST_SUM" ]; then
  echo "$(stamp) deploying refund_sync.mjs ($DST_SUM -> $SRC_SUM)" >> "$LOG"
  $DOCKER cp "$SRC" "$CONTAINER:$DST" 2>>"$LOG" || { hb false '"deploy_failed"'; exit 1; }
fi

TOKEN="$(cat "$DIR/.token" 2>/dev/null)"
# HARD TIMEOUT. Gmail list/get calls have been observed hanging indefinitely from
# this host. Without a bound, one hung run holds the flock forever and every
# future refund sync silently skips -- the failure looks exactly like "no refunds
# lately", which is the most dangerous way for this job to die.
# 9>&- CLOSES THE INHERITED LOCK FD. `exec 9>lock` leaves fd 9 open in this
# shell; without closing it the child inherits it, and `$( )` waits for EVERY
# writer to the pipe to exit -- so the substitution blocks even after node has
# finished. Verified 2026-07-27: the identical `docker exec` completed in ~60s run
# directly, and hung past 600s through this wrapper. < /dev/null for the same
# reason on the input side.
OUT="$(timeout "${REFUND_SYNC_TIMEOUT:-600}" $DOCKER exec \
        -e SPORTSBOOK_ANALYTICS_TOKEN="$TOKEN" \
        -e REFUND_WINDOW="${REFUND_WINDOW:-newer_than:30d}" \
        "$CONTAINER" node "$DST" 2>>"$LOG" 9>&- < /dev/null)"; RC=$?
if [ $RC -eq 124 ]; then
  echo "$(stamp) TIMED OUT after ${REFUND_SYNC_TIMEOUT:-600}s — lock released" >> "$LOG"
  hb false '"timeout"'; exit 0
fi
echo "$(stamp) rc=$RC $OUT" >> "$LOG"
if [ $RC -eq 0 ] && printf '%s' "$OUT" | grep -q '{'; then hb true "$OUT"; else hb false '"run_failed"'; fi
exit 0
