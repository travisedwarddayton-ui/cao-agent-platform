#!/usr/bin/env python3
"""How long does a deposit take, from ATH email to reconciled? Measured, not argued.

Carlos, on the 2026-07-22 call: "The problem is that the customers are used to
getting their funds in 5, 10 minutes max", and later: "you may want to look at it
yourself as well and see how delayed it was". This is that report.

Two legs, measured separately because they have different owners:

  INGEST     received_at -> ingested_at   (Gmail poll cadence, 3 min)
  RECONCILE  received_at -> reconciled_at (poll + reconcile cadence + RPA work)

On `ingested_at`
===============
It IS a real UTC timestamp and always has been in the live path
(`analytics.ingest_emails` stamps `%Y-%m-%dT%H:%M:%SZ`). But 20,575 rows carry a
DATE ONLY — residue of the one-time bulk backfill on 2026-07-25, which came in
through a different path. Those rows are reported as UNMEASURABLE and excluded.

They are deliberately NOT converted to `2026-07-25T00:00:00Z`. That would make a
day-precision guess look like a second-precision fact on an audit field feeding a
customer SLA. A missing number is honest; a fabricated one is not.

Steady state only
=================
The sync lists `newer_than:2d`, so its first runs swept up mail that was already
days old. Counting that as latency would report ~17 hours. Only emails RECEIVED
after the live path started stamping are measured.

    python sla_report.py [days]
"""
from __future__ import annotations

import os
import sys

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
SLA_MIN = float(os.environ.get("WININ_SLA_MINUTES", "10"))   # Carlos's stated ceiling


def _pct(series, q):
    return series.quantile(q) / 60.0


def main() -> int:
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    import lancedb
    import pandas as pd

    E = lancedb.connect(LAKE).open_table("sportsbook_emails").to_pandas()
    total = len(E)
    has_ts = E.ingested_at.astype(str).str.contains("T")
    unmeasurable = int((~has_ts).sum())

    f = E[has_ts].copy()
    f["ra"] = pd.to_datetime(f.received_at, errors="coerce", utc=True)
    f["ia"] = pd.to_datetime(f.ingested_at, errors="coerce", utc=True)
    f = f.dropna(subset=["ra", "ia"])
    if f.empty:
        print("no rows with a usable ingest timestamp yet")
        return 1

    live_start = f.ia.min()
    cutoff = pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=days)
    s = f[(f.ra >= live_start) & (f.ra >= cutoff)].copy()

    print(f"emails total           : {total:,}")
    print(f"  UNMEASURABLE (date-only ingest, 2026-07-25 backfill): {unmeasurable:,}")
    print(f"  live-path timestamps : {len(f):,}")
    print(f"  steady-state, last {days}d: {len(s):,}\n")
    if s.empty:
        print("no steady-state rows in window")
        return 1

    s["ingest_s"] = (s.ia - s.ra).dt.total_seconds()
    print("INGEST  (ATH email -> in our ledger)")
    for label, q in (("median", .5), ("p90", .9), ("p99", .99)):
        print(f"  {label:6s} {_pct(s.ingest_s, q):6.2f} min")
    print(f"  max    {s.ingest_s.max()/60:6.2f} min")
    print(f"  within {SLA_MIN:.0f} min: {(s.ingest_s <= SLA_MIN*60).mean()*100:.1f}%")

    r = s[s.reconciled == True].copy()  # noqa: E712
    r["rat"] = pd.to_datetime(r.reconciled_at, errors="coerce", utc=True)
    r = r.dropna(subset=["rat"])
    print(f"\nRECONCILE  (ATH email -> settled)   n={len(r)}")
    if r.empty:
        print("  no reconciled rows in the steady-state window yet")
        return 0
    r["recon_s"] = (r.rat - r.ra).dt.total_seconds()
    r = r[r.recon_s >= 0]
    for label, q in (("median", .5), ("p90", .9), ("p99", .99)):
        print(f"  {label:6s} {_pct(r.recon_s, q):6.2f} min")
    print(f"  max    {r.recon_s.max()/60:6.2f} min")
    within = (r.recon_s <= SLA_MIN*60).mean()*100
    print(f"  within {SLA_MIN:.0f} min: {within:.1f}%   <- the customer-facing number")
    print(f"\nVERDICT: {'MEETS' if within >= 90 else 'MISSES'} the {SLA_MIN:.0f}-minute expectation "
          f"({within:.1f}% of settled deposits)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
