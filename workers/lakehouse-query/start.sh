#!/usr/bin/env bash
# Launch the lakehouse query sidecar (read-only, tenant-scoped SQL over the CAO
# lakehouse; serves the CAO platform, which cannot read LanceDB natively).
#
# Reboot-durable via a @reboot crontab entry — deliberately NOT a systemd unit,
# because `systemctl daemon-reload` on this box revokes --gpus from running
# containers. Same reasoning as workers/sportsbook-analytics/start.sh.
set -euo pipefail
cd "$(dirname "$0")"
export LAKEHOUSE_QUERY_PORT="${LAKEHOUSE_QUERY_PORT:-8141}"
[ -f .token ] && export LAKEHOUSE_QUERY_TOKEN="$(cat .token)"
exec /mnt/projects/Deathstar-Lakehouse/.venv/bin/python service.py >> /tmp/lakehouse-query.log 2>&1
