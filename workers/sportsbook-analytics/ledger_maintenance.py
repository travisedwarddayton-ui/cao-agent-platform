#!/usr/bin/env python3
"""Durability + scalability maintenance for the gmail ledger (sportsbook_emails).

The 3-min Gmail->lakehouse sync writes a new table VERSION every run (~480/day),
which fragments the table and slowly degrades reads. Run daily (off-peak), this
compacts fragments and prunes old versions (optimize()).

Idempotent and NON-DESTRUCTIVE: compaction only; the row count must be preserved
(asserted). Exits non-zero if the row count changed, so the cron log surfaces any
anomaly.

Deferred (scale trigger): a scalar index on message_id would keep the sync's
merge_insert dedup O(log n), but message_id is stored LargeUtf8 which LanceDB's
BTree/Bitmap indexes reject — it needs a Utf8 column migration first. At <100k rows
the merge_insert scan is sub-second, so this is intentionally deferred until
ingest latency (logged by the sync heartbeat) warrants the migration.
"""
import os
import sys
import json
import lancedb

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
TABLE = os.environ.get("LEDGER_TABLE", "sportsbook_emails")


def main() -> int:
    db = lancedb.connect(LAKE)
    t = db.open_table(TABLE)
    rows_before = t.count_rows()
    v_before = t.version

    compacted = False
    try:
        from datetime import timedelta
        t.optimize(cleanup_older_than=timedelta(days=1))   # compact + prune >1d-old versions
        compacted = True
    except TypeError:
        try:
            t.optimize()
            compacted = True
        except Exception as e:
            print(f"optimize: {e}", file=sys.stderr)
    except Exception as e:
        print(f"optimize: {e}", file=sys.stderr)

    rows_after = t.count_rows()
    ok = rows_before == rows_after
    print(json.dumps({
        "table": TABLE, "rows_before": rows_before, "rows_after": rows_after,
        "version_before": v_before, "version_after": t.version,
        "compacted": compacted, "row_count_preserved": ok,
    }))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
