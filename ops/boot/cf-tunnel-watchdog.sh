#!/usr/bin/env bash
# cf-tunnel-watchdog.sh
# Heals the "zombie connection" boot bug: after a reboot, cloudflared can register
# edge connections that Cloudflare's control plane never marks healthy (the local
# daemon reports N ha_connections while the CF API reports status=down / conns=0),
# so the edge returns HTTP 530 / error 1033 for every hostname on that tunnel.
# cloudflared does not self-heal this state. This watchdog asks Cloudflare (the
# ground truth) whether each managed tunnel is healthy and restarts the matching
# systemd service when it is not. It only acts on tunnels whose service is running,
# so it never fights a deliberately-stopped tunnel, and it keys off CF tunnel status
# (not the origin app) so a crashed app never triggers a pointless tunnel restart.
set -uo pipefail

ENV=/home/deathstar/.config/cloudflare/apostles.env
[ -r "$ENV" ] || { echo "cf-watchdog: $ENV unreadable; abort"; exit 0; }
set -a; . "$ENV"; set +a
: "${CLOUDFLARE_ACCOUNT_ID:?}" "${CLOUDFLARE_API_TOKEN:?}"
API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/cfd_tunnel"

# tunnel-id -> systemd service
declare -A TUN=(
  [2861720e-ca64-4cb8-8d2e-c67d5e9a4c5b]=cloudflared-apostles.service
  [ff64e74c-d091-4bf6-b46d-92bce0466b38]=cloudflared-nyu.service
)

for id in "${!TUN[@]}"; do
  svc="${TUN[$id]}"
  # Only heal tunnels whose service is supposed to be up.
  systemctl is-active --quiet "$svc" || { echo "cf-watchdog: $svc inactive, skip"; continue; }

  read -r status conns < <(
    curl -s --max-time 20 -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" "$API/$id" \
    | python3 -c 'import sys,json
try:
    r=(json.load(sys.stdin).get("result") or {})
    print(r.get("status","unknown"), len(r.get("connections") or []))
except Exception:
    print("apierror 0")' 2>/dev/null
  )
  status="${status:-apierror}"; conns="${conns:-0}"

  # Do not restart on an API/network hiccup — only on a definitive "down".
  if [ "$status" = "apierror" ] || [ "$status" = "unknown" ]; then
    echo "cf-watchdog: $svc CF status unavailable ($status), leaving alone"
    continue
  fi

  if [ "$status" != "healthy" ] || [ "$conns" -eq 0 ]; then
    echo "cf-watchdog: $svc UNHEALTHY (status=$status conns=$conns) -> restart"
    systemctl restart "$svc"
  else
    echo "cf-watchdog: $svc healthy (conns=$conns)"
  fi
done
