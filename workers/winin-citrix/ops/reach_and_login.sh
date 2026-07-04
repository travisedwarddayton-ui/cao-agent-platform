#!/bin/bash
# Turnkey IWCS reach + login. ONE VPN attempt, always tears down, NO retry.
#
#   VPN (openfortivpn) → StoreFront (Playwright browser, http:80) → .ica
#     → wfica (root Xvfb, MIT-SHM disabled) → published Chrome → IWCS
#     → conditional Citrix EULA → OCR-located one-time IWCS login.
#
# Proven end-to-end 2026-07-04 (lands on the IWCS Customer Search console).
# Runs as a normal user; sudo is used ONLY for openfortivpn + Xvfb + wfica.
# NO credential is hardcoded — user/pass are read from .env at runtime.
#
# Config via env (all optional; sensible repo-relative defaults):
#   WININ_ENV        path to the (gitignored) .env         [<worker>/.env]
#   WININ_WORK       artifact dir (logs/screenshots/.ica)  [/tmp/winin-ops]
#   WININ_VENV       python with playwright+requests       [<worker>/.venv-diag/bin/python]
#   WININ_VPN_CONF   openfortivpn config (0600 root)       [/etc/winin-worker/vpn.conf]
#   WININ_STOREFRONT_IP                                    [10.101.116.41]
set -u
OPS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W="$(cd "$OPS/.." && pwd)"
ENV="${WININ_ENV:-$W/.env}"
WORK="${WININ_WORK:-/tmp/winin-ops}"; mkdir -p "$WORK"
export WININ_ENV="$ENV" WININ_WORK="$WORK"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$W/.pw-browsers}"
VENV="${WININ_VENV:-$W/.venv-diag/bin/python}"
VPN_CONF="${WININ_VPN_CONF:-/etc/winin-worker/vpn.conf}"
SF="${WININ_STOREFRONT_IP:-10.101.116.41}"
LOG="$WORK/vpn.log"; ICA="$WORK/winin_launch.ica"; SHOT="$WORK/iwcs_render.png"
: > "$LOG"; rm -f "$ICA" "$SHOT"

teardown() {
  echo "================ TEARDOWN ================"
  sudo pkill -INT -f "openfortivpn -c $VPN_CONF" 2>/dev/null
  for i in $(seq 1 15); do pgrep -f "openfortivpn -c $VPN_CONF" >/dev/null || break; sleep 1; done
  sudo pkill -TERM -f "openfortivpn -c $VPN_CONF" 2>/dev/null
  sudo pkill -9 -f wfica 2>/dev/null
  sudo pkill -9 -f 'Xvfb :99' 2>/dev/null
  sleep 1
  ip link show ppp0 >/dev/null 2>&1 && echo "WARN: ppp0 still present" || echo "clean: ppp0 removed"
  pgrep -f "openfortivpn -c $VPN_CONF" >/dev/null && echo "WARN: openfortivpn alive" || echo "clean: openfortivpn gone"
}
trap teardown EXIT

# guard: refuse if not clean (match the real instance signature, not the loose word)
if pgrep -x openfortivpn >/dev/null || pgrep -f "openfortivpn -c $VPN_CONF" >/dev/null || ip link show ppp0 >/dev/null 2>&1; then
  echo ">>> NOT CLEAN — aborting without connecting"; trap - EXIT; exit 3
fi

echo ">>> $(date '+%H:%M:%S') launching ONE openfortivpn attempt"
sudo setsid openfortivpn -c "$VPN_CONF" >>"$LOG" 2>&1 &
UP=0
for i in $(seq 1 150); do
  if ip route 2>/dev/null | grep -q 'ppp0' && timeout 3 bash -c "cat </dev/null >/dev/tcp/$SF/80" 2>/dev/null; then
    UP=1; echo ">>> $(date '+%H:%M:%S') TUNNEL UP at ~${i}s"; break
  fi
  pgrep -f "openfortivpn -c $VPN_CONF" >/dev/null || { echo ">>> openfortivpn exited early (~${i}s)"; break; }
  sleep 1
done
if [ "$UP" != "1" ]; then echo ">>> FAIL: tunnel did not finalize in 150s — no retry"; exit 0; fi

echo; echo "########## PART A: capture Resources/List 500 body ##########"
python3 "$OPS/diag_500_body.py" 2>&1 | sed 's/^/  A| /'

echo; echo "########## PART B: Playwright browser login → .ica ##########"
"$VENV" "$OPS/diag_playwright_login.py" "$ICA" 2>&1 | sed 's/^/  B| /'

if [ -s "$ICA" ] && head -c 200 "$ICA" | grep -qiE '\[WFClient\]|\[ApplicationServers\]|\[Encoding\]'; then
  echo; echo "########## PART C: valid .ica captured → render IWCS via wfica ##########"
  # Fresh Xvfb as ROOT (same user as wfica) with MIT-SHM DISABLED — cross-user
  # shared memory otherwise crashes wfica with BadAccess(MIT-SHM) at HDX render.
  sudo pkill -f 'Xvfb :99' 2>/dev/null; sleep 1
  sudo Xvfb :99 -screen 0 1920x1080x24 -ac -extension MIT-SHM >/dev/null 2>&1 &
  sleep 3
  sudo env HOME=/var/lib/winin-worker ICAROOT=/opt/Citrix/ICAClient DISPLAY=:99 \
       /opt/Citrix/ICAClient/wfica "$ICA" >"$WORK/wfica.log" 2>&1 &
  for i in $(seq 1 40); do
    n=$(xwininfo -display :99 -tree -root 2>/dev/null | grep -c '0x[0-9a-f]* "')
    [ "${n:-0}" -ge 2 ] && break; sleep 1
  done
  import -display :99 -window root "$WORK/iwcs_render_pre_eula.png" 2>/dev/null && echo "  pre-EULA screenshot"
  # CONDITIONAL: accept the one-time Citrix EULA ONLY if actually present
  echo "  --- conditional EULA check ---"
  python3 "$OPS/eula_accept_run.py" :99 25 2>&1 | sed 's/^/    /'
  for i in $(seq 1 20); do
    big=$(xwininfo -display :99 -tree -root 2>/dev/null | grep -oE '[0-9]+x[0-9]+\+' | awk -Fx '{if($1+0>=800)print}' | head -1)
    [ -n "$big" ] && break; sleep 1
  done
  import -display :99 -window root "$SHOT" 2>/dev/null && echo "  post-EULA screenshot → $SHOT"
  echo "  windows on :99:"; xwininfo -display :99 -tree -root 2>/dev/null | grep '0x[0-9a-f]* "' | head -8

  # ── PART D: ONE-TIME IWCS login (RPA: OCR-locate fields → type → Enter). No retry. ──
  IWU=$(grep -E '^WININ_IWCS_USERNAME=' "$ENV" | cut -d= -f2-)
  IWP=$(grep -E '^WININ_IWCS_PASSWORD=' "$ENV" | cut -d= -f2-)
  if [ -n "$IWU" ] && xwininfo -display :99 -tree -root 2>/dev/null | grep -qi 'Integrated Wallet :: Login'; then
    export DISPLAY=:99
    echo "  --- PART D: ONE-TIME IWCS login as $IWU ---"
    import -display :99 -window root "$WORK/iwcs_loginpage.png" 2>/dev/null
    # Locate fields: OCR labels + connected-components boxes, cross-checked. Fail-closed.
    read UX UY PX PY METHOD <<<"$(bash "$OPS/locate_fields.sh" "$WORK/iwcs_loginpage.png")"
    if [ "$UX" = "FAIL" ] || [ -z "$UX" ] || [ -z "$PX" ]; then
      echo ">>> RESULT: field location FAILED [$UX $UY $PX $PY $METHOD] — NOT typing. Fail-closed; account untouched."
    else
      echo "    located via [$METHOD]: username=($UX,$UY) password=($PX,$PY)"
      xdotool mousemove --sync $UX $UY; sleep 0.4; xdotool click 1; sleep 0.5
      xdotool key --clearmodifiers ctrl+a; xdotool key --clearmodifiers Delete; sleep 0.2
      xdotool type --clearmodifiers --delay 60 "$IWU"; sleep 0.3
      xdotool key --clearmodifiers Escape; sleep 0.4
      xdotool mousemove --sync $PX $PY; sleep 0.4; xdotool click 1; sleep 0.5
      xdotool key --clearmodifiers ctrl+a; xdotool key --clearmodifiers Delete; sleep 0.2
      xdotool type --clearmodifiers --delay 60 "$IWP"; sleep 0.3
      xdotool key --clearmodifiers Escape; sleep 0.4
      import -display :99 -window root "$WORK/iwcs_prelogin.png" 2>/dev/null && echo "    pre-submit screenshot"
      # Single submit via Enter — no retry regardless of outcome
      xdotool key --clearmodifiers Return
      echo "    submitted via Enter ONCE; waiting for result..."
      sleep 8
      import -display :99 -window root "$WORK/iwcs_afterlogin.png" 2>/dev/null && echo "    post-login screenshot → $WORK/iwcs_afterlogin.png"
      echo "    window titles after:"; xwininfo -display :99 -tree -root 2>/dev/null | grep -oE '"[^"]*"' | grep -iE 'wallet|chrome|error|login|home|main|search' | head -6
      echo ">>> RESULT: IWCS login submitted ONCE as $IWU — inspect iwcs_afterlogin.png (success / error / lockout)."
    fi
  else
    echo ">>> RESULT: reached IWCS login page; no creds set OR login window absent — NO login attempted."
  fi
else
  echo ">>> RESULT: PARTIAL — see PART A 500 body + PART B result. .ica not captured by browser either."
fi
echo ">>> artifacts in $WORK  (report: diag_500_report.txt | ica: winin_launch.ica | shots: iwcs_*.png)"
