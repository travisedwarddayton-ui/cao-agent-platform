#!/usr/bin/env python3
"""Run the IWCS ledger scrape for one customer (RPA-driven, OCR read boundary).
Read-only. Assumes the session is on the customer's details/Balance-history page."""
import json, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))


def main() -> int:
    phone = sys.argv[1] if len(sys.argv) > 1 else "5555550100"
    account = sys.argv[2] if len(sys.argv) > 2 else phone
    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph

    page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))
    out = build_ledger_scrape_graph().invoke({
        "phone": phone, "account": account, "page": page,
        "date_from": os.environ.get("WININ_LEDGER_FROM","01/01/2020"),
        "max_pages": int(os.environ.get("WININ_LEDGER_MAX_PAGES","80")),
    })
    print("LEDGER_SCRAPE " + json.dumps({
        "pages_walked": out.get("pages_walked"),
        "rows": len(out.get("rows") or []),
        "stored": out.get("stored"),
        "clean": out.get("clean"),
        "quarantined": out.get("quarantined"),
        "error": out.get("error"),
    }))
    return 0 if not out.get("error") else 1


if __name__ == "__main__":
    raise SystemExit(main())
