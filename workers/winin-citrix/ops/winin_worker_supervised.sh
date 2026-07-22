#!/bin/bash
# Supervised winin RPA worker. Runs the HTTP server INSIDE the winin-vpn
# container's network namespace (the worker piggybacks the sidecar's tunnel).
# Managed by systemd (Restart=always); this wrapper re-resolves the container
# PID on every (re)start, so it survives sidecar restarts too.
set -uo pipefail
BASE=/mnt/projects/dev/cao-agent-platform/workers/winin-citrix

VPNPID=""
for i in $(seq 1 30); do
  VPNPID=$(docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1 2>/dev/null)
  [ -n "$VPNPID" ] && [ "$VPNPID" != "0" ] && break
  sleep 2
done
[ -n "$VPNPID" ] && [ "$VPNPID" != "0" ] || { echo "winin-vpn container not up — cannot start worker"; exit 1; }

# nsenter needs root (systemd runs us as root); drop to deathstar for the worker.
exec nsenter --net=/proc/"$VPNPID"/ns/net -- \
  runuser -u deathstar -- \
  env DISPLAY=:99 HOME=/var/lib/winin-worker ICAROOT=/opt/Citrix/ICAClient \
  "$BASE/.venv/bin/python" "$BASE/ops/run_worker.py"
