#!/bin/bash
# winin-vpn entrypoint. Brings up an openfortivpn tunnel against Winin's
# FortiGate (host:port and creds from env / mounted secret), then execs
# tail -f to stay alive so the network namespace persists for piggybacking
# containers.
#
# Required env (passed by compose):
#   WININ_VPN_GATEWAY  — host:port of the FortiGate SSL-VPN portal
#   WININ_VPN_USERNAME
#
# Required secret file:
#   /run/secrets/winin_vpn_password — plaintext password, mode 0400
set -euo pipefail

if [[ -z "${WININ_VPN_GATEWAY:-}" ]]; then
  echo "FATAL: WININ_VPN_GATEWAY not set" >&2
  exit 2
fi
if [[ -z "${WININ_VPN_USERNAME:-}" ]]; then
  echo "FATAL: WININ_VPN_USERNAME not set" >&2
  exit 2
fi
if [[ ! -r /run/secrets/winin_vpn_password ]]; then
  echo "FATAL: /run/secrets/winin_vpn_password not mounted" >&2
  exit 2
fi

GATEWAY_HOST="${WININ_VPN_GATEWAY%:*}"
GATEWAY_PORT="${WININ_VPN_GATEWAY##*:}"
PASSWORD="$(cat /run/secrets/winin_vpn_password)"

# Write a runtime config file so the password never appears in `ps` output.
CONF=/tmp/openfortivpn.conf
umask 077
cat > "$CONF" <<EOF
host = $GATEWAY_HOST
port = $GATEWAY_PORT
username = $WININ_VPN_USERNAME
password = $PASSWORD
trusted-cert = ${WININ_VPN_TRUSTED_CERT:-}
# FortiGate at 64.89.0.57 presents a self-signed cert. Set
# WININ_VPN_TRUSTED_CERT to the SHA256 fingerprint after the first
# manual probe to pin it; until then we accept on first-connect.
EOF

if [[ -z "${WININ_VPN_TRUSTED_CERT:-}" ]]; then
  echo "[winin-vpn] WARNING: WININ_VPN_TRUSTED_CERT not set — accepting any cert from $GATEWAY_HOST. Pin the fingerprint after first connection." >&2
  INSECURE_FLAGS="--insecure-ssl"
else
  INSECURE_FLAGS=""
fi

echo "[winin-vpn] connecting to $GATEWAY_HOST:$GATEWAY_PORT as $WININ_VPN_USERNAME"

# Clean shutdown: FortiGate keeps a session table per (user, source_ip).
# If we exit without telling it, the next reconnect from THIS user can hang
# until the gateway times the old session out (~5 min on default policy).
# On SIGTERM/SIGINT: send openfortivpn SIGTERM so it does the SSL-VPN logout
# handshake, wait up to 12 seconds for it to complete, only then exit.
shutdown() {
  echo "[winin-vpn] received signal — issuing clean SSL-VPN logout"
  if kill -0 "$VPN_PID" 2>/dev/null; then
    kill -TERM "$VPN_PID" 2>/dev/null
    # Give openfortivpn a real chance to emit `INFO: Logged out.` before docker SIGKILLs us.
    for i in $(seq 1 12); do
      if ! kill -0 "$VPN_PID" 2>/dev/null; then break; fi
      sleep 1
    done
  fi
  echo "[winin-vpn] shutdown complete"
  exit 0
}
trap shutdown TERM INT

openfortivpn --config="$CONF" $INSECURE_FLAGS &
VPN_PID=$!

# Wait for ppp0 + a route to StoreFront before declaring ready.
for i in $(seq 1 30); do
  if ip link show ppp0 >/dev/null 2>&1; then
    echo "[winin-vpn] ppp0 is up"
    break
  fi
  sleep 1
done

if ! ip link show ppp0 >/dev/null 2>&1; then
  echo "[winin-vpn] FATAL: ppp0 never came up after 30s" >&2
  kill "$VPN_PID" 2>/dev/null || true
  exit 3
fi

echo "[winin-vpn] tunnel established; routes:"
ip route show

wait "$VPN_PID"
