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

# Re-warm submits an IWCS login. That account has a TWO-STRIKE lockout, so a
# minute-cadence retry is as dangerous as VPN churn — it just locks a different
# account. Same shape of guard, shorter cooldown since a cold session is cheap to
# retry once things are genuinely healthy again.
REWARM_COOLDOWN_S="${WININ_REWARM_COOLDOWN_S:-600}"
RSTAMP="$MON/.rewarm.stamp"

rewarm() {   # kill stale wfica, re-run the deterministic OCR login on the live tunnel
  local now last
  now=$(date +%s); last=$(cat "$RSTAMP" 2>/dev/null || echo 0)
  if [ $(( now - last )) -lt "$REWARM_COOLDOWN_S" ]; then
    log "re-warm SUPPRESSED: last attempt $(( (now-last)/60 ))m ago (2-strike IWCS lockout)"
    return 1
  fi
  date +%s > "$RSTAMP"
  local vp; vp=$(vpnpid)
  pkill -9 -x wfica 2>/dev/null || true
  DISPLAY=:99 xdpyinfo >/dev/null 2>&1 || systemctl start winin-xvfb.service 2>/dev/null
  nsenter --net=/proc/"$vp"/ns/net -- runuser -u deathstar -- \
    env DISPLAY=:99 HOME=/var/lib/winin-worker ICAROOT=/opt/Citrix/ICAClient \
    bash -c "cd $BASE && ./.venv/bin/python ops/warm_session.py" >>"$MON/warmkeeper.log" 2>&1
}

# ── churn guards ────────────────────────────────────────────────────────────
# Auto-reconnect is normally a HUMAN decision here, and for a specific reason:
# rapid connect/disconnect churn on 2026-07-04 poisoned the shared `cdevarona`
# FortiGate account into an authenticate-but-won't-finalise state that did not
# self-heal for hours, and a failed connect counts against login-attempt-limit on
# an account CARLOS ALSO USES. Locking him out is a worse outcome than a cold
# session.
#
# This script may reconnect unattended (Travis, 2026-07-28: "keep the IWCS
# connection alive" — the 8h FortiGate ceiling makes a reconnect unavoidable), so
# the churn it could cause is bounded HERE rather than left to good behaviour:
#
#   COOLDOWN  no second attempt within 30 min, however often cron fires
#   DAILY CAP at most 6 attempts per calendar day, then it stops and asks
#
# A minute-cadence cron with an unbounded retry is precisely the mechanism that
# reproduces the 07-04 lockout at scale, overnight, with nobody watching.
COOLDOWN_S="${WININ_RECONNECT_COOLDOWN_S:-1800}"
DAILY_CAP="${WININ_RECONNECT_DAILY_CAP:-6}"
STAMP="$MON/.reconnect.stamp"
COUNT="$MON/.reconnect.count.$(date +%F)"

may_reconnect() {
  local now last n
  now=$(date +%s)
  last=$(cat "$STAMP" 2>/dev/null || echo 0)
  if [ $(( now - last )) -lt "$COOLDOWN_S" ]; then
    log "reconnect SUPPRESSED: last attempt $(( (now-last)/60 ))m ago, cooldown ${COOLDOWN_S}s"
    return 1
  fi
  n=$(cat "$COUNT" 2>/dev/null || echo 0)
  if [ "$n" -ge "$DAILY_CAP" ]; then
    log "reconnect SUPPRESSED: $n attempts today >= cap $DAILY_CAP — NEEDS A HUMAN"
    return 1
  fi
  date +%s > "$STAMP"
  echo $(( n + 1 )) > "$COUNT"
  log "reconnect attempt $(( n + 1 ))/$DAILY_CAP today"
  return 0
}

reconnect_tunnel() {   # bring the sidecar tunnel up (ONE attempt) — used on drop or pre-ceiling
  may_reconnect || return 1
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
