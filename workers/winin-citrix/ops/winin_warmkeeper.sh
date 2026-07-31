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

BLOCKED_FLAG="$MON/iwcs_account_blocked.flag"

rewarm() {   # rebuild the IWCS session NON-destructively
  local now last
  # A blocked account is the one failure a cooldown cannot help with. The
  # cooldown below spaces attempts out; this stops them. Without it, a locked
  # account still gets a login submitted every REWARM_COOLDOWN_S forever, which
  # is how 2026-07-31 spent nine and a half hours re-submitting into a lock.
  if [ -f "$BLOCKED_FLAG" ]; then
    log "re-warm HALTED: IWCS account is BLOCKED ($(head -1 "$BLOCKED_FLAG" 2>/dev/null)) — a human must clear $BLOCKED_FLAG after Winin/IGT unblock it"
    return 1
  fi
  now=$(date +%s); last=$(cat "$RSTAMP" 2>/dev/null || echo 0)
  if [ $(( now - last )) -lt "$REWARM_COOLDOWN_S" ]; then
    log "re-warm SUPPRESSED: last attempt $(( (now-last)/60 ))m ago (2-strike IWCS lockout)"
    return 1
  fi
  date +%s > "$RSTAMP"
  # Delegate to ops/recover_session.sh. The old body did `pkill -9 -x wfica` and
  # then ran warm_session.py, which enters ACCESS_ORDER at storefront_login --
  # immediately upstream of launch_wfica and its unconditional
  # `pkill -f "Xvfb :99"`. That path DESTROYS the session on entry and its tile
  # lookup is fragile on a slow store, so a re-warm could take a healthy console
  # down and fail to rebuild it (2026-07-28, hour-long outage).
  #
  # recover_session.sh exits 0 immediately when already warm, never kills a live
  # display, captures the .ica and launches back-to-back (the ticket is
  # single-use, ~100s), and starts the app login at locate_fields so the
  # destructive nodes cannot run.
  #
  # Running it from CRON also matters: a Citrix client launched from an
  # interactive shell is reaped when that shell exits, so the session only
  # survives when something long-lived (cron) owns the launch.
  "$BASE/ops/recover_session.sh" >>"$MON/warmkeeper.log" 2>&1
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
#   COOLDOWN   no second attempt within 30 min, however often cron fires
#   RETRY CAP  at most 2 CONSECUTIVE FAILED attempts, then it stops and asks
#
# A minute-cadence cron with an unbounded retry is precisely the mechanism that
# reproduces the 07-04 lockout at scale, overnight, with nobody watching.
#
# Why the cap counts CONSECUTIVE FAILURES rather than attempts-per-day (Travis,
# 2026-07-28: "max retries to 2 ... the rule was designed so that we did not lock
# ourselves out"): the FortiGate ceiling is a hard 8h, so staying up 24/7 needs
# roughly THREE reconnects a day just for normal cycling. A flat daily cap of 2
# would therefore guarantee a cold session every day — it would be capping success,
# not risk. Lockout comes from hammering a gateway that is REFUSING us, so that is
# what is counted. A reconnect that works resets the counter to zero; two that fail
# back to back stop the loop and ask for a human.
COOLDOWN_S="${WININ_RECONNECT_COOLDOWN_S:-1800}"
RETRY_CAP="${WININ_RECONNECT_RETRY_CAP:-2}"
STAMP="$MON/.reconnect.stamp"
FAILS="$MON/.reconnect.fails"

may_reconnect() {
  local now last n
  now=$(date +%s)
  last=$(cat "$STAMP" 2>/dev/null || echo 0)
  if [ $(( now - last )) -lt "$COOLDOWN_S" ]; then
    log "reconnect SUPPRESSED: last attempt $(( (now-last)/60 ))m ago, cooldown ${COOLDOWN_S}s"
    return 1
  fi
  n=$(cat "$FAILS" 2>/dev/null || echo 0)
  if [ "$n" -ge "$RETRY_CAP" ]; then
    log "reconnect SUPPRESSED: $n consecutive failures >= cap $RETRY_CAP — NEEDS A HUMAN"
    return 1
  fi
  date +%s > "$STAMP"
  log "reconnect attempt (consecutive failures so far: $n/$RETRY_CAP)"
  return 0
}

reconnect_tunnel() {   # bring the sidecar tunnel up (ONE attempt) — used on drop or pre-ceiling
  may_reconnect || return 1
  ( cd "$ROOT" && env COMPOSE_BAKE=false docker compose --profile winin up -d --no-build --force-recreate winin-vpn ) >>"$MON/warmkeeper.log" 2>&1
  for i in $(seq 1 30); do tunnel_up && break; sleep 2; done
  # Judge the attempt by the OUTCOME, not by having made it. A success clears the
  # budget so normal 8h cycling never walks into the cap; a failure spends one.
  if tunnel_up; then
    echo 0 > "$FAILS"
    log "reconnect OK — consecutive-failure count reset"
    return 0
  fi
  echo $(( $(cat "$FAILS" 2>/dev/null || echo 0) + 1 )) > "$FAILS"
  log "reconnect FAILED — consecutive failures now $(cat "$FAILS")/$RETRY_CAP"
  return 1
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
  # RECORD THE DEATH, not just the recovery.
  #
  # A vanished session currently leaves no reason anywhere: the client writes
  # nothing on the way out (2026-07-28, client.log ends at CreateSurface) and
  # ctxcwalogd gives timing only. One bit splits the remaining hypotheses at the
  # moment coldness is FIRST observed, which is the only moment it is cheap:
  #
  #   client alive, no window  -> rendering / VDA-side session loss
  #   client gone,  no window  -> the ICA client itself died or was terminated
  #
  # Two deaths on 2026-07-28 (a 2h34m session and a 15m one) could not be told
  # apart without it, and that is the layer still not isolated.
  C=$(printf 'wf''ica')          # split so this script's own cmdline never matches
  if pgrep -x "$C" >/dev/null 2>&1; then
    log "session COLD, client STILL RUNNING (pid $(pgrep -x "$C" | tr '\n' ' ')) — window lost with a live client"
  else
    log "session COLD, client GONE — the ICA client exited"
  fi
  log "session COLD (no warm Integrated Wallet window) → re-warm"
  rewarm; exit 0
fi
# healthy: nothing to do.
