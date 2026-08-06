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
LAUNCH_PID=$!   # the sudo wrapper; the real client is its wfica descendant (see below)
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

# Record WHICH client is serving this session, so the reaper can tell the live one
# from the corpses without guessing. This has to be recorded here because nothing
# else can recover it later: the client does NOT set _NET_WM_PID (verified
# 2026-08-06 against a live session -- xdotool getwindowpid on the Integrated
# Wallet window returns empty), every client shares one cmdline, and setsid gives
# each launch its own session so there is no ancestry path back to a launcher.
# A failed launch leaves its client resident behind a Wfica_ErrorOrInfo dialog, so
# without this file "which wfica is real" is unanswerable and the only options are
# a blanket pkill (took the desktop down for an hour on 2026-07-28) or nothing.
LIVE_PID=$(pgrep -P "$LAUNCH_PID" -x "$CLIENT" 2>/dev/null | head -1)
[ -n "$LIVE_PID" ] || LIVE_PID=$(pgrep -x "$CLIENT" 2>/dev/null | tail -1)
if [ -n "$LIVE_PID" ]; then
  printf '%s %s %s\n' "$LIVE_PID" "$(ps -o pgid= -p "$LIVE_PID" 2>/dev/null | tr -d ' ')" \
    "$(date +%s)" > "$MON/.live_client"
  log "live client pid=$LIVE_PID pgid=$(ps -o pgid= -p "$LIVE_PID" 2>/dev/null | tr -d ' ')"
fi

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
log "still not authenticated ($T)"; exit 1
