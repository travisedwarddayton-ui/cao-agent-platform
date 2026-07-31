#!/usr/bin/env bash
# Rebuild a dead IWCS session, using the sequence PROVEN to work on 2026-07-28
# when the graph path could not. Idempotent: exits 0 immediately if already warm.
#
# Why this exists separately from warm_session.py: that runner enters ACCESS_ORDER
# at storefront_login, which is immediately upstream of launch_wfica, and
# launch_wfica opens with an unconditional `pkill -f "Xvfb :99"`. So the graph path
# is destructive on entry and its tile lookup is fragile on a slow store. This
# script does the same job without destroying anything it cannot rebuild.
set -uo pipefail
BASE=/mnt/projects/dev/cao-agent-platform/workers/winin-citrix
MON=/var/lib/winin-worker/monitor
DISP="${WININ_DISPLAY:-:99}"
CLIENT=$(printf 'wf''ica')          # split so our own cmdline never matches pkill -f
log(){ echo "$(date '+%F %T') recover: $*"; }

exec 9>"$MON/.recover.lock"; flock -n 9 || { log "another recovery in flight"; exit 0; }

# ── Blocked account is TERMINAL ────────────────────────────────────────────────
# IWCS locks the operator account after repeated failed logins, and this script
# is a minute-cadence cron job that submits one on every cold session. On
# 2026-07-31 that combination locked the account at ~08:45Z and then kept
# re-submitting into the lock for nine and a half hours, roughly 56 attempts,
# because a rejected login and an unrenderable session were the same "still not
# authenticated" outcome to everything upstream.
#
# The flag is cleared BY A HUMAN, after the account is unblocked. Nothing here
# times it out: a self-clearing lock guard is just a slower version of the loop
# that caused this.
BLOCKED_FLAG="$MON/iwcs_account_blocked.flag"
if [ -f "$BLOCKED_FLAG" ]; then
  log "REFUSING: IWCS account is flagged BLOCKED ($(head -1 "$BLOCKED_FLAG" 2>/dev/null)). Retrying cannot clear it. Clear $BLOCKED_FLAG once Winin/IGT confirm the account is unblocked."
  exit 3
fi

warm_title(){ DISPLAY="$DISP" xdotool search --name 'Integrated Wallet' getwindowname %@ 2>/dev/null | head -1; }

T=$(warm_title)
if [ -n "$T" ] && ! echo "$T" | grep -qiE 'log ?on|login|sign in'; then
  log "already warm ($T) — nothing to do"; exit 0
fi

VP=$(sudo -n docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1 2>/dev/null) || exit 1
[ -n "$VP" ] && [ "$VP" != "0" ] || { log "VPN down — not our job"; exit 1; }

# Display must exist; only create it if genuinely absent (never kill a live one).
DISPLAY="$DISP" xdpyinfo >/dev/null 2>&1 || {
  log "starting Xvfb $DISP"
  # 9>&- so the long-lived child does not inherit (and therefore hold) the
  # recovery flock — see the client launch below.
  sudo -n setsid Xvfb "$DISP" -screen 0 1920x1080x24 -ac -extension MIT-SHM >/dev/null 2>&1 < /dev/null 9>&- &
  sleep 3
}

# The launch ticket in a .ica is single-use and expires in ~100s, so capture and
# launch must be back to back. Capturing separately is what made the first manual
# attempts fail with a rendered-but-empty session.
log "capturing .ica"
timeout 400 sudo -n nsenter --net=/proc/"$VP"/ns/net -- sudo -u deathstar \
  env HOME=/var/lib/winin-worker $(grep -E '^STOREFRONT_' "$BASE/.env" | tr '\n' ' ') \
  "$BASE/.venv/bin/python" "$BASE/ops/capture_ica.py" >>"$MON/recover.log" 2>&1
[ -s /tmp/winin-ops/winin_launch.ica ] || { log "no .ica captured — StoreFront problem"; exit 1; }

log "launching client"
# Launch as ROOT. Xvfb :99 runs as root, and the HDX renderer needs to match it:
# launching the client as deathstar against a root-owned display produced mapped
# windows with ZERO pixels -- PR-ST-IWCS present at full 1920x1080, screen solid
# black, root capture 174 bytes. Proven both ways on 2026-07-28: as root it
# rendered in 20s; as deathstar it never painted. The
# "Home directory not accessible" line is a red herring -- it appears on
# successful launches too.
# 9>&- CLOSES the flock fd in the client. Without it the client — which outlives
# this script by design — inherits fd 9 and keeps the .recover.lock held forever,
# so every later recovery hits "another recovery in flight" and exits 0. Observed
# 2026-07-28: a client stranded on the VDA's Windows sign-in screen held the lock
# from 22:31 onward and the warmkeeper could not rebuild the session at all.
sudo -n setsid nsenter --net=/proc/"$VP"/ns/net -- \
  env HOME=/var/lib/winin-worker ICAROOT=/opt/Citrix/ICAClient DISPLAY="$DISP" \
  "/opt/Citrix/ICAClient/$CLIENT" /tmp/winin-ops/winin_launch.ica \
  >>/var/lib/winin-worker/ica/client.log 2>&1 < /dev/null 9>&- &
# ^ NOT /tmp. systemd-tmpfiles can clear /tmp under a session that has been up for
# hours, taking the only client-side record of that session with it — the same
# reason the locks moved out of /tmp. The client log is the ONLY place a
# transport-level disconnect could ever show up, so it has to outlive the session
# it describes. (Verified 2026-07-28: the log ends at CreateSurface and the client
# writes nothing on the way out, so a death currently leaves no reason anywhere —
# see the COLD-detection record in winin_warmkeeper.sh for the other half.)

for i in $(seq 1 24); do [ -n "$(warm_title)" ] && break; sleep 4; done
[ -n "$(warm_title)" ] || { log "session did not render"; exit 1; }
log "rendered: $(warm_title)"

DISPLAY="$DISP" "$BASE/.venv/bin/python" -c "
from winin_worker.normalize_window import normalize; print(normalize('$DISP').ok)" >/dev/null 2>&1

# App login only — start at locate_fields so the destructive launch nodes cannot run.
if warm_title | grep -qiE 'log ?on|login|sign in'; then
  log "IWCS login"
  timeout 400 sudo -n nsenter --net=/proc/"$VP"/ns/net -- sudo -u deathstar \
    env HOME=/var/lib/winin-worker DISPLAY="$DISP" WININ_WARM_START=locate_fields \
    "$BASE/.venv/bin/python" "$BASE/ops/warm_session.py" >>"$MON/recover.log" 2>&1
  sleep 4
  # The graph fills the form but its submit click does not always land; the
  # calibrated Login button finishes the job without retyping (no extra attempt).
  if warm_title | grep -qiE 'log ?on|login|sign in'; then
    WID=$(DISPLAY="$DISP" xdotool search --name 'Integrated Wallet' | head -1)
    DISPLAY="$DISP" xdotool windowactivate --sync "$WID" 2>/dev/null
    DISPLAY="$DISP" xdotool mousemove 442 311 click 1
    sleep 8
  fi
fi

T=$(warm_title)
if [ -n "$T" ] && ! echo "$T" | grep -qiE 'log ?on|login|sign in'; then
  DISPLAY="$DISP" "$BASE/.venv/bin/python" -c "
from winin_worker.normalize_window import normalize; normalize('$DISP')" >/dev/null 2>&1
  python3 -c "
import json,time; json.dump({'session_ready':True,'ts':int(time.time()),'source':'recover_session'},
open('$MON/session_warm.json','w'))" 2>/dev/null
  log "RECOVERED: $T"; exit 0
fi
# Before calling this a session problem, ask IWCS what it actually said. The
# post-login shot is already on disk; the only reason this looked like a session
# failure for nine hours is that nobody read the page, only the window titles.
#
# OCR is local tesseract (no vision API, per the read-path rule). Full-page OCR
# drops characters on this small red text — measured, it reads "Your account s
# blocked" — so the match is on the two words that survive, not on the sentence.
SHOT=/tmp/winin-ops/iwcs_afterlogin.png
if [ -s "$SHOT" ] && command -v tesseract >/dev/null 2>&1; then
  PAGE=$(tesseract "$SHOT" - 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -s '[:space:]' ' ')
  if echo "$PAGE" | grep -q 'account' && echo "$PAGE" | grep -q 'blocked'; then
    {
      echo "$(date '+%F %T %Z') IWCS answered the login with an account-blocked notice"
      echo "evidence: $SHOT"
      echo "cleared by: a human, AFTER Winin/IGT confirm the operator account is unblocked"
    } > "$BLOCKED_FLAG"
    log "HALT: IWCS says the account is BLOCKED. Wrote $BLOCKED_FLAG — no further re-warm will run until a human clears it."
    exit 3
  fi
fi
log "still not authenticated ($T)"; exit 1
