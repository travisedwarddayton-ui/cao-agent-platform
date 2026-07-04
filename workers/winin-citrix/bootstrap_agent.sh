#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# winin RPA agent bootstrap — stand up a self-registering RPA agent on THIS
# machine (ours) and wire it to call home to the cao orchestrator.
#
# One-command deploy: installs the deterministic-RPA execution stack (Xvfb +
# xdotool + xclip for clipboard reads + Citrix Workspace), brings up the VPN +
# IWCS Citrix session, starts the winin worker HTTP agent, and REGISTERS with
# the orchestrator so it can be driven programmatically.
#
# Production is deterministic RPA (xdotool navigation + clipboard reads).
# OCR is installed only as a TEST/verification aid (extras: .[ocr]), never on
# the prod read path.
#
# Usage:
#   ORCH_URL=https://<orchestrator>/agents   VPN_PASSWORD=****   ./bootstrap_agent.sh
# Idempotent: safe to re-run.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ── config (env-overridable) ────────────────────────────────────────────────
ORCH_URL="${ORCH_URL:-http://localhost:8099/agents}"       # orchestrator callback base
AGENT_ID="${AGENT_ID:-$(hostname)-winin}"
AGENT_PORT="${AGENT_PORT:-8130}"
DISPLAY_NUM="${DISPLAY_NUM:-99}"
WORKER_DIR="${WORKER_DIR:-$(cd "$(dirname "$0")" && pwd)}"
CITRIX_DEB="${CITRIX_DEB:-}"                                # path/URL to icaclient .deb (Citrix-gated)
STATE_DIR="${STATE_DIR:-/var/lib/winin-agent}"
LOG(){ echo "[bootstrap $(date +%T)] $*"; }

# ── 1. deterministic-RPA execution stack (apt) ──────────────────────────────
LOG "installing execution stack…"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    xvfb xdotool xclip xsel imagemagick x11-utils openfortivpn python3-venv curl

# ── 2. Citrix Workspace App (wfica) — Citrix-gated, not in apt ───────────────
if ! command -v wfica >/dev/null 2>&1 && [ ! -x /opt/Citrix/ICAClient/wfica ]; then
  if [ -n "$CITRIX_DEB" ]; then
    LOG "installing Citrix Workspace App from $CITRIX_DEB"
    tmp=$(mktemp --suffix=.deb); curl -fsSL "$CITRIX_DEB" -o "$tmp" 2>/dev/null || cp "$CITRIX_DEB" "$tmp"
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$tmp"
  else
    LOG "WARN: Citrix Workspace App missing and CITRIX_DEB unset."
    LOG "      Provide the icaclient .deb: CITRIX_DEB=/path/or/url ./bootstrap_agent.sh"
  fi
fi

# ── 3. deploy the RPA agent (winin worker) + test-only OCR extras ────────────
LOG "installing winin worker (agent) …"
cd "$WORKER_DIR"
python3 -m venv .venv 2>/dev/null || true
./.venv/bin/pip install -q -e '.[ocr]'          # ocr = TEST-only verification tools
./.venv/bin/playwright install-deps chromium >/dev/null 2>&1 || true
./.venv/bin/playwright install chromium        >/dev/null 2>&1 || true

# ── 4. Xvfb virtual display for the Citrix session ──────────────────────────
if ! xdpyinfo -display ":$DISPLAY_NUM" >/dev/null 2>&1; then
  LOG "starting Xvfb :$DISPLAY_NUM (1920x1080)"
  Xvfb ":$DISPLAY_NUM" -screen 0 1920x1080x24 >/tmp/xvfb.log 2>&1 &
  sleep 2
fi
export DISPLAY=":$DISPLAY_NUM"

# ── 5. VPN into Winin VPC (needs VPN_PASSWORD) ──────────────────────────────
if [ -n "${VPN_PASSWORD:-}" ]; then
  LOG "connecting openfortivpn to ${WININ_VPN_GATEWAY:-64.89.0.57:10443} as ${WININ_VPN_USERNAME:-cdevarona}"
  sudo mkdir -p "$STATE_DIR"
  printf 'host = %s\nport = %s\nusername = %s\npassword = %s\ntrusted-cert = %s\n' \
    "${WININ_VPN_GATEWAY%%:*}" "${WININ_VPN_GATEWAY##*:}" "${WININ_VPN_USERNAME:-cdevarona}" \
    "$VPN_PASSWORD" "${VPN_TRUSTED_CERT:-}" | sudo tee "$STATE_DIR/vpn.conf" >/dev/null
  sudo openfortivpn -c "$STATE_DIR/vpn.conf" >/tmp/vpn.log 2>&1 &
  sleep 8
else
  LOG "WARN: VPN_PASSWORD unset — skipping VPN. IWCS unreachable until connected."
fi

# ── 6. start the agent HTTP server ──────────────────────────────────────────
LOG "starting winin RPA agent on :$AGENT_PORT"
DISPLAY=":$DISPLAY_NUM" WININ_READ_BACKEND="${WININ_READ_BACKEND:-rpa_clipboard}" \
  nohup ./.venv/bin/python -m uvicorn winin_worker.http_server:app \
  --host 0.0.0.0 --port "$AGENT_PORT" >/tmp/winin-agent.log 2>&1 &
sleep 4

# ── 7. register with the orchestrator (call home) ───────────────────────────
LOG "registering agent '$AGENT_ID' with orchestrator $ORCH_URL"
curl -fsS -X POST "$ORCH_URL/register" -H 'content-type: application/json' -d "$(cat <<JSON
{"agent_id":"$AGENT_ID","host":"$(hostname)","endpoint":"http://$(hostname):$AGENT_PORT",
 "display":":$DISPLAY_NUM","caps":["deposit","voucher","verify","role-check"],
 "read_backend":"rpa_clipboard","vpn":$( [ -n "${VPN_PASSWORD:-}" ] && echo true || echo false )}
JSON
)" 2>/dev/null && LOG "registered ✓" || LOG "WARN: registration failed (orchestrator unreachable?)"

LOG "done. agent health: curl http://localhost:$AGENT_PORT/healthz"
LOG "next: run  ./.venv/bin/python -m winin_worker.iwcs_calibrate  once IWCS is warm."
