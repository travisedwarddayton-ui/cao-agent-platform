"""READ-ONLY: verify the deposit-graph OCR read path (search name + read_balance)
against the live session. No form fill, no deposit."""
import sys
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
from winin_worker.ocr_read import get_reader
page = XvfbPage(display=":99", viewport=(1920, 1080))
search = build_search_graph()
reader = get_reader()  # OCR reader
for phone in (sys.argv[1:] or ["9392268877"]):
    print(f"\n== {phone} ==")
    s = search.invoke({"phone": phone, "expected_name": None, "page": page})
    if not s.get("found"):
        print(f"  search FAILED: {s.get('error')}"); continue
    print(f"  search OCR name: {s.get('customer')!r}")
    r = reader.read_balance(page)   # the deposit-graph 'balance' read, via OCR
    print(f"  read_balance OCR: ok={r.ok} fields={r.fields} reason={r.reason!r}")
print("\nDONE (read-only)")
