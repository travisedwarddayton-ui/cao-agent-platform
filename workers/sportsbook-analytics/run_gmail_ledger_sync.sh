#!/usr/bin/env bash
# Every 3 min (host cron): Gmail -> lakehouse `sportsbook_emails` (gmail ledger)
# sync, run INSIDE the agents container (which holds the Gmail OAuth client + the
# compiled parser). Insert-only + idempotent, so overlapping windows are safe.
# flock -n skips this run if the previous one is still going (no pileups).
set -uo pipefail
exec flock -n /tmp/gmail-ledger-sync.lock \
  sudo -n docker exec cao-agent-platform-agents-1 node /app/tokens/gmail_ledger_sync.mjs
