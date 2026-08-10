#!/usr/bin/env python3
"""Compaction + version-prune maintenance for high-cadence CAO lakehouse ledgers.

WHY THIS EXISTS
---------------
Lance writes a fresh manifest on EVERY commit, and each manifest re-lists every
data fragment in the table. Manifest size therefore grows linearly with fragment
count, so cumulative manifest bytes grow with the SQUARE of the commit count.

`winin_process_ledger` is written one commit per LangGraph node (see
process_ledger.py::instrument_builder) and driven by the */3 min reconcile and
ledger-sync crons. Measured 2026-08-04: 14,246 commits in one day producing
45.2 GB of manifests over 1.2 GB of real data -- 38x write amplification, with
average manifest size climbing 2,611 KB -> 4,136 KB across the same 17 hours.
The table reached 98 GB (91 GB of it `_versions`) and filled /mnt/projects to
92%. It had never been compacted; the pre-existing sportsbook-analytics job was
hardcoded to a single unrelated table.

pylance's own guidance is to optimize after "more than 20 data modification
operations". This table was at 44,936 versions.

WHAT IT DOES
------------
`Table.optimize()` is Lance's documented VACUUM equivalent: compact fragments,
prune versions older than the retention horizon, update indices. Current rows
are never touched and the latest version is never removed -- what a prune costs
is time-travel/rollback to states older than the horizon, nothing else.

SAFETY PROPERTIES
-----------------
* Serialised against the live writers with flock on the winin sync lock, waited
  for over a bounded window rather than grabbed non-blocking. A non-blocking grab
  silently starves against a lock that is held nearly continuously, which is how
  this job did nothing at all for 133 straight hours. Bounded, so a stuck writer
  still cannot make maintenance hang holding a money-path lock.
* `delete_unverified` is NEVER set: pylance warns it can corrupt a dataset while
  another process is working on it, and writers land here every 3 minutes.
* Asserts `rows_after >= rows_before`, NOT equality. Row count legitimately
  INCREASES during a run because the */3 min writers keep appending. Asserting
  equality is what made the previous job unusable on a live table.
* Verifies entry_id uniqueness after the run, so a merge that silently duplicated
  keys surfaces as a non-zero exit rather than as a quiet data defect.
* Refuses to start without disk headroom: compaction writes new fragments BEFORE
  old-version files are pruned, so free space dips before it recovers.
* Per-table retention. High-cadence tables need an hours-scale horizon; a 1-day
  horizon is useless here because quadratic growth means the last 24h holds the
  LARGEST manifests (proven 2026-07-28: a days=1 prune reclaimed only 6 of 30 GB).
"""
from __future__ import annotations

import fcntl
import json
import os
import shutil
import sys
import time
from datetime import timedelta

import lancedb

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
LOCK_PATH = os.environ.get("WININ_LEDGER_LOCK", "/var/lib/winin-worker/ledger/.sync.lock")

# Compaction needs room to write new fragments before old versions are pruned.
MIN_FREE_GB = float(os.environ.get("MAINT_MIN_FREE_GB", "12"))

# How long to keep trying for the sync lock before giving up for this hour.
# A bare non-blocking grab is NOT enough: run_ledger_sync.sh takes this same lock
# on a */3 min cron and a Citrix sync routinely outlives its own 3 min gap, so the
# lock is held very nearly continuously. Measured 2026-08-10: 133 consecutive
# hourly runs skipped with "sync lock held" and NOT ONE succeeded after 2026-08-04,
# which let _versions regrow to 134 GB over 9.5 GB of data and filled the volume
# to 98%. The window has to span several sync cycles to land in a gap between them.
LOCK_WAIT_S = float(os.environ.get("MAINT_LOCK_WAIT_S", "600"))
LOCK_POLL_S = 2.0

# Per-table retention horizon. Keep this a LIST -- cloning the script per table is
# how the winin ledger went uncovered for two weeks.
TABLES: list[dict] = [
    # one commit per graph node, */3 min crons -> hours, not days
    {"name": "winin_process_ledger", "retain": timedelta(hours=1), "key": "entry_id"},
    # lower cadence but same pathology: _versions was 102 MB over 19 MB of data
    {"name": "iwcs_ledger", "retain": timedelta(hours=6), "key": None},
]


def _dir_bytes(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


def _table_footprint(name: str) -> dict:
    base = os.path.join(LAKE, f"{name}.lance")
    out = {}
    for part in ("_versions", "data", "_transactions"):
        p = os.path.join(base, part)
        out[part] = _dir_bytes(p) if os.path.isdir(p) else 0
    out["total"] = sum(out.values())
    return out


def _duplicate_keys(tbl, key: str) -> int:
    """Count duplicated key values. Returns -1 if the check could not run."""
    try:
        import pyarrow.compute as pc

        col = tbl.to_lance().to_table(columns=[key])[key]
        counts = pc.value_counts(col)
        return sum(1 for c in counts.field("counts") if c.as_py() > 1)
    except Exception as exc:  # pragma: no cover - diagnostic only
        print(f"dup-check unavailable for {key}: {exc}", file=sys.stderr)
        return -1


def maintain(db, spec: dict) -> dict:
    name = spec["name"]
    result: dict = {"table": name, "retain_seconds": int(spec["retain"].total_seconds())}

    tbl = db.open_table(name)
    result["rows_before"] = tbl.count_rows()
    result["version_before"] = tbl.version
    result["bytes_before"] = _table_footprint(name)

    # delete_unverified stays False: writers are live on this dataset.
    tbl.optimize(cleanup_older_than=spec["retain"], delete_unverified=False)

    result["rows_after"] = tbl.count_rows()
    result["version_after"] = tbl.version
    result["bytes_after"] = _table_footprint(name)
    result["bytes_reclaimed"] = result["bytes_before"]["total"] - result["bytes_after"]["total"]

    # Live table: writers append during the run, so rows may only ever grow.
    result["rows_preserved"] = result["rows_after"] >= result["rows_before"]

    if spec.get("key"):
        dups = _duplicate_keys(tbl, spec["key"])
        result["duplicate_keys"] = dups
        result["keys_unique"] = dups == 0
    else:
        result["keys_unique"] = True

    result["ok"] = bool(result["rows_preserved"] and result["keys_unique"])
    return result


def _acquire(lock, wait_s: float):
    """Poll for the exclusive lock until wait_s elapses.

    Returns seconds spent waiting, or None if it stayed contended throughout.
    Polling LOCK_NB rather than a blocking flock keeps the timeout explicit and
    avoids putting a signal handler around the lancedb call that follows.
    """
    deadline = time.monotonic() + wait_s
    started = time.monotonic()
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return round(time.monotonic() - started, 1)
        except BlockingIOError:
            if time.monotonic() >= deadline:
                return None
            time.sleep(LOCK_POLL_S)


def main() -> int:
    free_gb = shutil.disk_usage(LAKE).free / 1024**3
    if free_gb < MIN_FREE_GB:
        print(json.dumps({
            "skipped": "insufficient headroom",
            "free_gb": round(free_gb, 1),
            "required_gb": MIN_FREE_GB,
        }))
        return 1

    lock_dir = os.path.dirname(LOCK_PATH)
    if lock_dir:
        os.makedirs(lock_dir, exist_ok=True)

    with open(LOCK_PATH, "a+") as lock:
        waited = _acquire(lock, LOCK_WAIT_S)
        if waited is None:
            # Still contended after the whole wait window. Skip rather than queue
            # forever behind a money-path writer; next hour's run tries again.
            print(json.dumps({
                "skipped": "sync lock held",
                "lock": LOCK_PATH,
                "waited_s": LOCK_WAIT_S,
            }))
            return 0

        db = lancedb.connect(LAKE)
        results = []
        for spec in TABLES:
            try:
                results.append(maintain(db, spec))
            except Exception as exc:
                results.append({"table": spec["name"], "ok": False, "error": str(exc)})

    ok = all(r.get("ok") for r in results)
    print(json.dumps({
        "free_gb_before": round(free_gb, 1),
        "free_gb_after": round(shutil.disk_usage(LAKE).free / 1024**3, 1),
        "lock_waited_s": waited,
        "results": results,
        "ok": ok,
    }))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
