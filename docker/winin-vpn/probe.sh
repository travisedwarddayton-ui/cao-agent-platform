#!/bin/bash
# One-shot posture probe. Run with `docker compose run --rm winin-vpn /probe.sh`.
# Brings the tunnel up, asks "can I reach StoreFront?", reports, exits.
# Tells us in 60 seconds whether FortiGate's host posture check is
# downgrading non-FortiClient connections (D1 in docs/winin.md).
set -euo pipefail

# Reuse entrypoint to bring tunnel up, in background so we control the
# lifecycle ourselves.
/entrypoint.sh &
VPN_PID=$!

cleanup() {
  echo "[probe] tearing down tunnel"
  kill -TERM "$VPN_PID" 2>/dev/null || true
  wait "$VPN_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Wait up to 30s for the tunnel.
for i in $(seq 1 30); do
  if ip link show ppp0 >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! ip link show ppp0 >/dev/null 2>&1; then
  echo "[probe] RESULT: tunnel-failed — openfortivpn did not bring up ppp0"
  exit 3
fi

echo
echo "[probe] tunnel is up. Trying targets through it…"

probe_one() {
  local label="$1" url="$2"
  local code
  code="$(curl --max-time 8 -ks -o /dev/null -w '%{http_code}' "$url" || echo 000)"
  printf '  %-22s %s  →  HTTP %s\n' "$label" "$url" "$code"
}

probe_one "StoreFront-root"     "http://10.101.116.41/"
probe_one "StoreFront-PR-STWeb" "http://10.101.116.41/Citrix/PR-STWeb/"
probe_one "IWCS-direct (expect timeout — D1, no route pushed)" "http://10.101.114.34:8080/iwcs/login.faces"

echo
echo "[probe] interpretation:"
echo "  • If StoreFront returned 200/302/401 → posture check is NOT blocking; we are go for Path A."
echo "  • If StoreFront timed out (HTTP 000) → posture check is blocking; need FortiGate exception or Path B."
echo "  • IWCS-direct timing out is EXPECTED (D1); StoreFront-via-canvas is the only intended path."
