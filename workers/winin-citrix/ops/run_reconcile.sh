#!/usr/bin/env bash
# Session-guarded reconcile cron. Runs the unified deposit pipeline over today's
# outstanding queue ONLY when the IWCS session infra is up (monitor GREEN + tunnel),
# else SKIPS — no VPN poke, no error storm. Shares the single-session lock with
# run_ledger_sync so two drivers never touch the Citrix :99 display at once.
#
# MODE is self-selected INSIDE the pipeline: sync by day, write at night IF armed.
# This cron leaves WININ_EXECUTE_ENABLED UNSET -> SYNC-ONLY by default. To arm night
# writes, add `WININ_EXECUTE_ENABLED=true` to the crontab line (a deliberate edit).
#
# Idempotent (guard_idempotency + posting_ledger + reconciled flags), so a crash or
# reboot mid-run resumes safely on the next tick — nothing double-posts.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"     # .../ops
ROOT="$(dirname "$HERE")"                                 # .../winin-citrix
VENV="$ROOT/.venv/bin/python"
MONITOR="/var/lib/winin-worker/monitor/latest.json"
SESSION_LOCK="/var/lib/winin-worker/ledger/.sync.lock"    # SHARED with run_ledger_sync
STATE="${WININ_RECON_STATE:-$HOME/.local/state/winin-reconcile}"
HEARTBEAT="$STATE/heartbeat.json"
LOG="$STATE/reconcile.log"
LIMIT="${WININ_RECON_LIMIT:-25}"
mkdir -p "$STATE"
stamp(){ date '+%Y-%m-%dT%H:%M:%S%z'; }
hb(){ printf '{"at":"%s","ran":%s,"detail":%s}\n' "$(stamp)" "$1" "$2" > "$HEARTBEAT"; }

# SINGLE PROCESS, GUARANTEED. Two guards, both non-blocking so a tick SKIPS
# rather than queues — at a 3-minute cadence a queue would build an unbounded
# backlog of drivers all wanting the one Citrix session.
#
#   this lock  — no two reconciles at once
#   SESSION_LOCK (below) — no reconcile while the ledger sync holds the session
#
# The lock lives in /var/lib/winin-worker, NOT /tmp: systemd-tmpfiles can clear
# /tmp under a long-running reconcile, after which a second process would create
# a fresh lock file and run concurrently with the first. A run can exceed 3
# minutes easily (a live scrape is ~2.5 min per customer), so overlap is the
# normal case to defend against, not an edge case.
LOCKDIR="/var/lib/winin-worker"
mkdir -p "$LOCKDIR" 2>/dev/null || LOCKDIR=/tmp
exec 9>"$LOCKDIR/winin-reconcile.lock"
flock -n 9 || exit 0

# 1) session-warmth guard — monitor GREEN + tunnel up. No monitor => treat as down.
warm="$(sudo -n cat "$MONITOR" 2>/dev/null | "$VENV" -c '
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    print("no"); raise SystemExit
print("yes" if (d.get("tunnel_up") and d.get("overall") == "GREEN") else "no")' 2>/dev/null || echo no)"
if [ "$warm" != "yes" ]; then
    echo "$(stamp) SKIP: session not warm (monitor not GREEN / tunnel down)" >> "$LOG"
    hb false '"session_not_warm"'
    exit 0
fi

# 2) run under the SHARED single-session lock; -n so we skip (never queue) if the
#    ledger sync (or a prior driver) holds it. Pipeline self-selects sync/write.
cd "$ROOT"
OUT="$(flock -n "$SESSION_LOCK" env \
        WININ_DISPLAY=:99 WININ_READ_BACKEND=ocr WININ_PROCESS_LEDGER=on \
        WININ_LAKEHOUSE_CAO="${WININ_LAKEHOUSE_CAO:-/mnt/projects/Deathstar-Lakehouse/lance/CAO}" \
        "$VENV" ops/deposit_pipeline_run.py "$LIMIT" 2>>"$LOG")"; RC=$?

if ! printf '%s' "$OUT" | grep -q 'SUMMARY'; then
    echo "$(stamp) SKIP/err: session lock busy or run produced no summary (rc=$RC)" >> "$LOG"
    hb false '"lock_busy_or_error"'
    exit 0
fi
SUM="$(printf '%s' "$OUT" | grep -o 'SUMMARY .*' | tail -1)"; SUM="${SUM#SUMMARY }"

# HONEST HEARTBEAT. A run that never saw the application is not a run.
# Until 2026-07-28 this reported ran=true with rc=0 for exactly those runs, so the
# 03:11-03:34, 19:39, 22:36 and 22:39 outages looked healthy on every surface we
# have while each tick was quietly holding deposits it had not looked at. The
# pipeline now names the condition; this is where it has to stop being invisible.
case "$SUM" in
  *'"stop_reason": "session_unavailable"'*|*'"stop_reason": "session_errors"'*)
    echo "$(stamp) SESSION DOWN rc=$RC $SUM" >> "$LOG"
    hb false '"session_unavailable"'
    exit 0
    ;;
esac
echo "$(stamp) ran rc=$RC $SUM" >> "$LOG"
hb true "$SUM"
exit 0
