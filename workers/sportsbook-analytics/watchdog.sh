#!/usr/bin/env bash
# Keep the :8140 sportsbook-analytics sidecar alive. It is BOTH the ingest WRITE
# endpoint (/ingest-emails) and the Finance viewer READ endpoint (/finance-today),
# so if it dies the ledger stops updating AND the Finance tab goes blank. earlyoom
# has killed it before, and only @reboot restarts it — this watchdog closes that
# gap. NOT a systemd unit: `systemctl daemon-reload` on this box revokes --gpus
# from the vLLM/qwen containers, so the sidecar deliberately lives on cron.
#
# Cron every 1 min: if /healthz is down, clear any hung listener and relaunch
# start.sh detached. flock so two ticks never double-launch.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
STATE="${GMAIL_LEDGER_STATE:-$HOME/.local/state/gmail-ledger}"
LOG="$STATE/watchdog.log"
mkdir -p "$STATE"
stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }

exec 9>/tmp/sportsbook-sidecar-watchdog.lock
flock -n 9 || exit 0   # a prior tick is already handling it

if curl -fsS -m 5 -o /dev/null http://127.0.0.1:8140/healthz 2>/dev/null; then
  exit 0   # healthy — nothing to do
fi

echo "$(stamp) sidecar /healthz DOWN — clearing any stale listener + relaunching" >> "$LOG"
# If a hung process still holds :8140, free the port so the relaunch can bind.
PID="$(ss -ltnp 2>/dev/null | grep ':8140 ' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 || true)"
[ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true

setsid bash -c "exec '$DIR/start.sh'" >> /tmp/sportsbook-analytics.log 2>&1 < /dev/null &
disown 2>/dev/null || true

# Confirm recovery without a foreground sleep loop (curl paces the retries).
if curl --retry 15 --retry-delay 1 --retry-connrefused -fsS -m 3 -o /dev/null \
     http://127.0.0.1:8140/healthz 2>/dev/null; then
  echo "$(stamp) sidecar back UP" >> "$LOG"
  exit 0
fi
echo "$(stamp) sidecar STILL DOWN after relaunch" >> "$LOG"
exit 1
