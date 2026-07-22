#!/bin/bash
# Auto-heal the winin IWCS connection so it stays warm 24/7 without a human.
# Runs every minute (systemd timer). Cheap checks only (no IWCS-driving probe);
# ONE reconnect/re-login attempt per trigger; a flock prevents overlap and
# double-attempts against the FortiGate. Moves NO money — connection only.
set -uo pipefail
BASE=/mnt/projects/dev/cao-agent-platform/workers/winin-citrix
ROOT=/mnt/projects/dev/cao-agent-platform
MON=/var/lib/winin-worker/monitor
LOCK="$MON/.warmkeeper.lock"
mkdir -p "$MON"
exec 9>"$LOCK"; flock -n 9 || exit 0

log() { echo "$(date '+%F %T') warmkeeper: $*"; }

vpnpid() { docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1 2>/dev/null; }
tunnel_up() { docker exec cao-agent-platform-winin-vpn-1 ip route 2>/dev/null | grep -q ppp0; }
# Cheap warmth check: an "Integrated Wallet" window that is NOT the login page.
warm_ok() {
  local t
  t=$(DISPLAY=:99 xdotool search --name 'Integrated Wallet' getwindowname %@ 2>/dev/null | head -1)
  [ -n "$t" ] && ! echo "$t" | grep -qiE 'log ?on|login|sign in'
}
budget_s() { python3 -c "import json;print(int(json.load(open('$MON/latest.json')).get('tunnel_budget_remaining_s') or 999999))" 2>/dev/null || echo 999999; }

rewarm() {   # kill stale wfica, re-run the deterministic OCR login on the live tunnel
  local vp; vp=$(vpnpid)
  pkill -9 -x wfica 2>/dev/null || true
  DISPLAY=:99 xdpyinfo >/dev/null 2>&1 || systemctl start winin-xvfb.service 2>/dev/null
  nsenter --net=/proc/"$vp"/ns/net -- runuser -u deathstar -- \
    env DISPLAY=:99 HOME=/var/lib/winin-worker ICAROOT=/opt/Citrix/ICAClient \
    bash -c "cd $BASE && ./.venv/bin/python ops/warm_session.py" >>"$MON/warmkeeper.log" 2>&1
}

reconnect_tunnel() {   # bring the sidecar tunnel up (ONE attempt) — used on drop or pre-ceiling
  ( cd "$ROOT" && env COMPOSE_BAKE=false docker compose --profile winin up -d --no-build --force-recreate winin-vpn ) >>"$MON/warmkeeper.log" 2>&1
  for i in $(seq 1 30); do tunnel_up && break; sleep 2; done
}

# 1) Tunnel down (or 8h ceiling already dropped it) → reconnect + re-login.
if ! tunnel_up; then
  log "tunnel DOWN → reconnect sidecar + re-warm"
  reconnect_tunnel; rewarm; exit 0
fi

# 2) Pre-emptive: within 15 min of the FortiGate 8h ceiling → cycle before it drops us.
B=$(budget_s)
if [ "$B" -lt 900 ]; then
  log "approaching 8h ceiling (${B}s) → pre-emptive reconnect + re-warm"
  reconnect_tunnel; rewarm; exit 0
fi

# 3) Tunnel up but session cold (window gone / on login page) → re-login on the live tunnel.
if ! warm_ok; then
  log "session COLD (no warm Integrated Wallet window) → re-warm"
  rewarm; exit 0
fi
# healthy: nothing to do.
