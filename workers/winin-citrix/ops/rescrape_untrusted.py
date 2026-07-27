#!/usr/bin/env python3
"""Re-scrape the customers whose mirror we cannot trust, worst money first.

Why these customers specifically
===============================
A row that fails the running-balance check is never used to settle a deposit --
correctly, since its amounts are not trustworthy. But that verdict is written once,
at scrape time, and nothing ever revisits it. A customer whose scrape went badly
therefore has a permanently untrusted mirror, and every deposit they ever make
sits outstanding forever because no candidate can be trusted to match it.

Measured 2026-07-27: 3 of 96 customers have mirrors >=50% untrusted, and they
account for 75 outstanding deposits worth $8,466.54. One has 30 rows of which ZERO
are clean.

Why re-scraping is likely to help NOW
=====================================
Those scrapes ran before today's fixes. Two of them matter here: pagination stopped
at ~30 rows, and a running-balance check over a TRUNCATED sequence must fail at the
seam because the rows that connect the arithmetic are missing. Depth is now walked
to the real end, so the same customer should verify further.

Read-only. No money leg. Ranked by outstanding VALUE, so a limited session window
buys the most unblocked deposits.

    python ops/rescrape_untrusted.py [limit] [min_bad_pct]
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "src"))
os.environ.setdefault("WININ_LAKEHOUSE_CAO",
                      "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
os.environ.setdefault("WININ_READ_BACKEND", "ocr")
os.environ.setdefault("WININ_PROCESS_LEDGER", "on")
os.environ["WININ_EXECUTE_ENABLED"] = "false"      # read-only, belt and braces

LAKE = os.environ["WININ_LAKEHOUSE_CAO"]


def targets(limit: int, min_bad_pct: float) -> list[dict]:
    """Untrusted customers, ranked by the outstanding money they block."""
    import lancedb
    db = lancedb.connect(LAKE)
    lg = db.open_table("iwcs_ledger").search().limit(200000).to_list()
    em = db.open_table("sportsbook_emails").search().limit(200000).to_list()

    stat: dict = {}
    for r in lg:
        ph = str(r.get("customer_phone") or "")
        if not ph:
            continue
        s = stat.setdefault(ph, {"rows": 0, "clean": 0})
        s["rows"] += 1
        s["clean"] += 1 if str(r.get("reconciled")) == "clean" else 0

    blocked: dict = {}
    for e in em:
        if e.get("reconciled"):
            continue
        ph = "".join(c for c in str(e.get("phone") or "") if c.isdigit())
        if ph:
            b = blocked.setdefault(ph, {"n": 0, "cents": 0})
            b["n"] += 1
            b["cents"] += int(e.get("amount_cents") or 0)

    out = []
    for ph, s in stat.items():
        bad_pct = (1 - s["clean"] / s["rows"]) * 100 if s["rows"] else 0
        if bad_pct < min_bad_pct:
            continue
        b = blocked.get(ph, {"n": 0, "cents": 0})
        out.append({"phone": ph, "rows": s["rows"], "clean": s["clean"],
                    "bad_pct": bad_pct, "blocked_n": b["n"], "blocked_cents": b["cents"]})
    out.sort(key=lambda x: x["blocked_cents"], reverse=True)
    return out[:limit]


def main() -> int:
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 5
    min_bad = float(sys.argv[2]) if len(sys.argv) > 2 else 50.0
    tg = targets(limit, min_bad)
    print(f"untrusted customers (>={min_bad:.0f}% non-clean), worst money first:")
    for t in tg:
        print(f"  {t['phone']}  rows={t['rows']:4d} clean={t['clean']:4d} "
              f"bad={t['bad_pct']:5.1f}%  blocks {t['blocked_n']:3d} deposit(s) "
              f"${t['blocked_cents']/100:,.2f}")
    if not tg:
        print("  none — every mirror is trusted")
        return 0
    if "--apply" not in sys.argv:
        print("\nDRY RUN — re-run with --apply against a WARM session to re-scrape.")
        return 0

    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.search_subgraph import build_search_graph
    from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph
    page = XvfbPage(display=":99", viewport=(1920, 1080))
    search, scrape = build_search_graph(), build_ledger_scrape_graph()
    for t in tg:
        ph = t["phone"]
        s = search.invoke({"phone": ph, "expected_name": None, "page": page})
        if not s.get("found"):
            print(f"  {ph}: NOT FOUND ({s.get('error')})", flush=True)
            continue
        out = scrape.invoke({"phone": ph, "account": ph, "page": page,
                             "date_from": "01/01/2026", "max_pages": 80})
        print(f"  {ph}: rows={len(out.get('rows') or [])} clean={out.get('clean')} "
              f"quarantined={out.get('quarantined')} stop={out.get('stop_reason')} "
              f"err={out.get('error')}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
