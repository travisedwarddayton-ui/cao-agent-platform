#!/usr/bin/env bash
# Keep the :8130 winin RPA sidecar alive.
#
# WHY THIS EXISTS
#   The sidecar is the ONLY way anything reaches IWCS: ops/run_ledger_sync.sh
#   drives it for the ledger mirror, and the app proxies /verify through it. When
#   it is down the 3-minute sync cron does not fail loudly, it logs
#   "worker unreachable (Connection refused) — skipping" and the mirror silently
#   stops growing, so deposits cannot reconcile at all. That is a costly failure
#   to detect by eye: on 2026-07-27 it sat down for hours before anyone noticed,
#   then died again the same evening. Two deaths, no supervision.
#
#   Deliberately NOT a systemd unit, for the same reason the :8140 watchdog is
#   not: `systemctl daemon-reload` on this box revokes --gpus from the vLLM/qwen
#   containers. Cron only. Mirrors workers/sportsbook-analytics/watchdog.sh.
#
# THE NETNS WRINKLE
#   The sidecar binds inside the winin-vpn container's network namespace so its
#   traffic exits through the FortiGate tunnel. It therefore NEVER listens on the
#   host, and `ss -ltn | grep 8130` on the host is always empty — that is not
#   evidence of failure. Both the health probe and the relaunch must nsenter.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
STATE="${WININ_WATCHDOG_STATE:-$HOME/.local/state/winin-sidecar}"
LOG="$STATE/watchdog.log"
VPN_CONTAINER="${WININ_VPN_CONTAINER:-cao-agent-platform-winin-vpn-1}"
mkdir -p "$STATE"
stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }

# flock so two ticks can never double-launch. A second uvicorn on :8130 would
# either bind-fail or, worse, drive the same single Citrix session concurrently.
exec 9>/var/lib/winin-worker/sidecar-watchdog.lock
flock -n 9 || exit 0

VPNPID="$(sudo -n docker inspect -f '{{.State.Pid}}' "$VPN_CONTAINER" 2>/dev/null)" || exit 0
[ -n "$VPNPID" ] && [ "$VPNPID" != "0" ] || exit 0   # VPN down: not our problem to fix

if sudo -n nsenter --net=/proc/"$VPNPID"/ns/net \
     curl -fsS -m 5 -o /dev/null http://127.0.0.1:8130/healthz 2>/dev/null; then
  exit 0                                             # healthy — nothing to do
fi

echo "$(stamp) :8130 /healthz DOWN — relaunching sidecar" >> "$LOG"

# Clear a hung listener before rebinding. Match on the uvicorn app path, and
# NEVER a bare 'http_server' pattern: pkill -f matches the pattern against every
# command line including this script's own, which is how a careless cleanup kills
# its own shell mid-restart (done exactly that on 2026-07-27).
pkill -f 'winin_worker\.http_server:app' 2>/dev/null || true

# run_worker.py is the engineered launcher: loads only the worker .env, strips
# ANTHROPIC_* so the vision path cannot run even if invoked, and pins
# DISPLAY=:99 / HOME / ICAROOT before exec'ing uvicorn.
sudo -n setsid nsenter --net=/proc/"$VPNPID"/ns/net -- sudo -u "$(id -un)" \
  "$ROOT/.venv/bin/python" "$HERE/run_worker.py" \
  >> /tmp/winin-agent.log 2>&1 < /dev/null &

sleep 8
if sudo -n nsenter --net=/proc/"$VPNPID"/ns/net \
     curl -fsS -m 5 -o /dev/null http://127.0.0.1:8130/healthz 2>/dev/null; then
  echo "$(stamp) sidecar back up" >> "$LOG"
else
  echo "$(stamp) relaunch did NOT come up — needs a human" >> "$LOG"
fi
