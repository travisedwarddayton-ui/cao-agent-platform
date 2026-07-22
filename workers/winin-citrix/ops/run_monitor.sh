#!/usr/bin/env bash
# Cron entrypoint for the read-only winin access-chain monitor.
#
# Observes only. It cannot connect, reconnect or restart anything -- see the
# module docstring in monitor_subgraph.py for why that is a hard requirement.
#
# flock -n means a slow tick is SKIPPED rather than queued, so ticks can never
# pile up into concurrent probing of a shared FortiGate account.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"

export WININ_MONITOR_DIR="${WININ_MONITOR_DIR:-/var/lib/winin-worker/monitor}"
mkdir -p "$WININ_MONITOR_DIR"

exec /usr/bin/flock -n "$WININ_MONITOR_DIR/.lock" \
  "$ROOT/.venv/bin/python" "$HERE/monitor_subgraph.py" \
  >>"$WININ_MONITOR_DIR/monitor.log" 2>&1
