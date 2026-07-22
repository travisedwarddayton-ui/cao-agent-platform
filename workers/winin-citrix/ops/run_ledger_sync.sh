#!/usr/bin/env bash
# 5-minute IWCS ledger sync (read-only). flock -n so a slow run is SKIPPED, not
# queued — the Citrix session is single-user and syncs must never overlap.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
LOGDIR="${WININ_LEDGER_LOGDIR:-/var/lib/winin-worker/ledger}"
mkdir -p "$LOGDIR"

# The worker lives in the VPN container's netns; reach it there.
VPNPID="$(sudo docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1 2>/dev/null)" || exit 0
[ -n "$VPNPID" ] || exit 0

export WININ_SIDECAR_URL="http://127.0.0.1:8130"
export WININ_SIDECAR_TOKEN="$(grep -E '^WININ_SIDECAR_TOKEN=' "$ROOT/.env" 2>/dev/null | cut -d= -f2)"

exec /usr/bin/flock -n "$LOGDIR/.sync.lock" \
  sudo nsenter --net=/proc/$VPNPID/ns/net -- sudo -u deathstar \
    env WININ_SIDECAR_URL="$WININ_SIDECAR_URL" WININ_SIDECAR_TOKEN="$WININ_SIDECAR_TOKEN" \
    "$ROOT/.venv/bin/python" "$HERE/ledger_sync_cron.py" \
  >>"$LOGDIR/sync.log" 2>&1
