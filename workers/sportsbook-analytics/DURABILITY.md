# Gmail → lakehouse ledger ingest: durability & scalability

The email ledger (`CAO.sportsbook_emails`) is fed live from Gmail every 3 minutes,
Mongo out of the data path. This is the operational contract for keeping that
pipeline alive across crashes and reboots.

## Components

| Piece | Where | Role |
|---|---|---|
| `service.py` (`:8140` sidecar) | host process (repo path) | write endpoint `POST /ingest-emails` + read endpoint `/finance-today`. LanceDB access. |
| `gmail_ledger_sync.mjs` | agents container `/app/tokens/` (volume) + repo canonical copy | fetch recent ATH emails (Gmail OAuth), parse, POST to the sidecar |
| `run_gmail_ledger_sync.sh` | host | 3-min wrapper: flock, container check, **self-repair** the `.mjs`, heartbeat |
| `watchdog.sh` | host | 1-min: relaunch the sidecar if `/healthz` is down |
| `check_ledger_fresh.sh` | host | 10-min: GREEN/AMBER/RED from the heartbeat |
| `ledger_maintenance.py` | host | daily 05:30 PR: compact fragments + prune old versions |

## Crontab (owned by `deathstar`; not version-controlled — recorded here)

```
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
@reboot     setsid bash .../start.sh                    # sidecar on boot
*/3 * * * * .../run_gmail_ledger_sync.sh                # the sync
* * * * *   .../watchdog.sh                             # sidecar keep-alive
*/10 * * * * .../check_ledger_fresh.sh                  # freshness alarm
30 9 * * *  .../ledger_maintenance.py                   # daily compaction (05:30 PR)
```

State/heartbeat/logs: `~/.local/state/gmail-ledger/` (persistent).

## Failure modes → recovery

- **Sidecar crashes / earlyoom-killed** → watchdog relaunches within ≤1 min. Verified
  by killing it: back up in ~1s. (It is BOTH ingest-write and Finance-read, so this
  is the highest-value guard.)
- **A sync run fails** (sidecar mid-restart, Gmail hiccup) → next 3-min tick retries;
  the `newer_than:2d` window backfills anything missed. Heartbeat `ok:false` → AMBER.
- **Sync stops entirely** (cron/container down) → heartbeat goes stale → RED within
  `GMAIL_LEDGER_STALE_MIN` (12 min).
- **`.mjs` lost** (volume wiped / fresh deploy) → wrapper restores it from the repo
  before the next run. Verified by deleting it in-container.
- **Runs overlap** → `flock` skips the new tick. No pileups.

## Reboot recovery (verified dependencies, not a live reboot)

Boot sequence: `docker` (enabled) starts the agents container (`restart:unless-stopped`)
→ `cron` (enabled) fires `@reboot` → sidecar starts → 1-min watchdog covers any race →
`*/3` sync resumes → the 2-day window backfills the downtime gap. `/mnt/projects`
(sidecar code + lakehouse) is an fstab ext4 mount, so it is present at boot.

## Scalability

- Sync fetch is bounded (`newer_than:2d`, ~200–400 msgs) regardless of ledger size.
- `merge_insert` is **insert-only** on `message_id` (never rewrites, never clobbers
  reconciled state); `finance_today` queries today-only. Both stay lean.
- Daily compaction stops the ~480-writes/day version churn from fragmenting the table.
- **Deferred (scale trigger):** a `message_id` index would keep merge dedup O(log n),
  but the column is `LargeUtf8` (LanceDB BTree/Bitmap reject it) — needs a Utf8 column
  migration. Sub-second at <100k rows; revisit when the heartbeat shows ingest slowing.
