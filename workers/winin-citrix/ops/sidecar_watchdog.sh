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

# A TRIPPED LATCH IS "DOWN", even though /healthz still answers 200.
#
# AuthFailureLatch.trip() logs "Worker disabled until winin-worker.service is
# restarted" and then every guarded endpoint 503s — but nothing ever restarted
# it, because /healthz keeps returning 200 and that is all this watchdog looked
# at. Measured 2026-07-31: one StoreFront subprocess timeout latched the sidecar
# off and it stayed latched, healthy-looking, until a human noticed. A guard that
# demands a restart and has nobody to ask is just an outage with a reason
# attached.
HEALTH="$(sudo -n nsenter --net=/proc/"$VPNPID"/ns/net \
            curl -fsS -m 5 http://127.0.0.1:8130/healthz 2>/dev/null)"
if [ -n "$HEALTH" ]; then
  if printf '%s' "$HEALTH" | grep -q '"tripped": *true'; then
    echo "$(stamp) :8130 healthy but auth_failure_latch TRIPPED — relaunching to clear it" >> "$LOG"
  else
    exit 0                                           # healthy — nothing to do
  fi
fi

echo "$(stamp) :8130 /healthz DOWN — relaunching sidecar" >> "$LOG"

# Clear a hung listener before rebinding. Match on the uvicorn app path, and
# NEVER a bare 'http_server' pattern: pkill -f matches the pattern against every
# command line including this script's own, which is how a careless cleanup kills
# its own shell mid-restart (done exactly that on 2026-07-27).
pkill -f 'winin_worker\.http_server:app' 2>/dev/null || true

# WAIT for it to actually exit before rebinding. uvicorn handles SIGTERM with a
# GRACEFUL shutdown: it stops accepting new connections but keeps the port bound
# until in-flight requests finish. A winin request can be a multi-minute Citrix
# drive, so "killed" and "gone" are far apart here.
#
# Relaunching into that window fails to bind, the watchdog reports success, and
# the sidecar is actually down until the next tick. Observed twice on 2026-07-28:
# a restart landed mid-/verify, the port stayed held, and a deposit POST hit
# connection-refused. Bounded wait, then proceed regardless — a stuck process
# should not stop us from trying.
for _ in $(seq 1 60); do
  pgrep -f 'winin_worker\.http_server:app' >/dev/null 2>&1 || break
  sleep 1
done

# run_worker.py is the engineered launcher: loads only the worker .env, strips
# ANTHROPIC_* so the vision path cannot run even if invoked, and pins
# DISPLAY=:99 / HOME / ICAROOT before exec'ing uvicorn.
# 9>&- CLOSES the inherited lock descriptor in the child. Without it the sidecar
# inherits fd 9 and therefore HOLDS the watchdog's flock for its entire lifetime,
# so every later tick hits `flock -n 9 || exit 0` and exits silently. The watchdog
# locks itself out the moment it succeeds, which is the worst possible failure
# mode: it looks installed and healthy while doing nothing at all.
#
# Cost it caused on 2026-07-28: the warmkeeper recreated the VPN container at
# 17:31 (pre-emptive 8h-ceiling cycle), which destroyed the netns the sidecar was
# nsenter'd into. The sidecar was left orphaned in a dead namespace, nothing was
# listening on :8130 in the new one, and the app reported "IWCS connection down"
# for over an hour. The watchdog had last acted at 16:39 and could not act again.
sudo -n setsid nsenter --net=/proc/"$VPNPID"/ns/net -- sudo -u "$(id -un)" \
  "$ROOT/.venv/bin/python" "$HERE/run_worker.py" \
  >> /tmp/winin-agent.log 2>&1 < /dev/null 9>&- &

sleep 8
if sudo -n nsenter --net=/proc/"$VPNPID"/ns/net \
     curl -fsS -m 5 -o /dev/null http://127.0.0.1:8130/healthz 2>/dev/null; then
  echo "$(stamp) sidecar back up" >> "$LOG"
else
  echo "$(stamp) relaunch did NOT come up — needs a human" >> "$LOG"
fi
