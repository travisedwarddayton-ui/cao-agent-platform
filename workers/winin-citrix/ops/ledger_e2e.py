"""END-TO-END: run search -> ledger scrape (both instrumented), so every node
logs its output to CAO.winin_process_ledger. Read-only (no deposit)."""
import os, sys
os.environ["WININ_PROCESS_LEDGER"] = "on"
os.environ.setdefault("WININ_READ_BACKEND", "ocr")
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph
phone = sys.argv[1] if len(sys.argv) > 1 else "9392438366"
page = XvfbPage(display=":99", viewport=(1920, 1080))
s = build_search_graph().invoke({"phone": phone, "expected_name": None, "page": page})
print(f"[search]  found={s.get('found')} customer={s.get('customer')!r} run={s.get('_run_id')} nodes={s.get('_seq')}")
o = build_ledger_scrape_graph().invoke({"phone": phone, "account": phone, "page": page, "date_from": "", "max_pages": 2})
print(f"[scrape]  rows={len(o.get('rows') or [])} clean={o.get('clean')} run={o.get('_run_id')} nodes={o.get('_seq')}")
print("DONE (read-only e2e)")
