"""LIVE OCR-17 validation against the warm IWCS session (read-only):
search -> balance history -> read_transaction_rows + read_result_count via OCR."""
import sys
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph
from winin_worker.ocr_read import get_reader

phone = sys.argv[1] if len(sys.argv) > 1 else "9392438366"
page = XvfbPage(display=":99", viewport=(1920, 1080))
reader = get_reader()

s = build_search_graph().invoke({"phone": phone, "expected_name": None, "page": page})
print(f"[search] found={s.get('found')} customer={s.get('customer')!r} err={s.get('error')}")
if not s.get("found"):
    sys.exit(0)

# navigate to balance history (page 1 only), leaving the page on the balance-history table
out = build_ledger_scrape_graph().invoke({"phone": phone, "account": phone, "page": page,
                                          "date_from": "", "max_pages": 1})
print(f"[scrape ] rows={len(out.get('rows') or [])} clean={out.get('clean')} err={out.get('error')}")

# LIVE OCR-17 calls on the live page
rows = reader.read_transaction_rows(page)
print(f"[LIVE read_transaction_rows] -> {len(rows) if rows else 0} rows")
for r in (rows or [])[:6]:
    print("   ", r)
print(f"[LIVE read_result_count]     -> {reader.read_result_count(page)}  (balance-history page, not a results list)")
print("DONE (read-only)")
