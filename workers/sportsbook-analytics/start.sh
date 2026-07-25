#!/usr/bin/env bash
# Launch the Sportsbook LOB analytics sidecar (reads the CAO lakehouse, serves
# :8140 to the CAO platform). Token is read from .token (kept out of crontab).
# Reboot-durable via a @reboot crontab entry — deliberately NOT a systemd unit,
# because `systemctl daemon-reload` on this box revokes --gpus from the running
# vLLM/qwen containers the platform's LLM depends on.
set -euo pipefail
cd "$(dirname "$0")"
export SPORTSBOOK_ANALYTICS_PORT="${SPORTSBOOK_ANALYTICS_PORT:-8140}"
export SPORTSBOOK_ANALYTICS_TOKEN="$(cat .token)"
export CAO_LAKEHOUSE="${CAO_LAKEHOUSE:-/mnt/projects/Deathstar-Lakehouse/lance/CAO}"
exec /mnt/projects/Deathstar-Lakehouse/.venv/bin/python service.py
