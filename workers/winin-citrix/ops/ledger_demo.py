"""Demo: trace a LIVE search-graph run into the winin process ledger."""
import sys
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
from winin_worker import process_ledger as pl

phone = sys.argv[1] if len(sys.argv) > 1 else "9392268877"
page = XvfbPage(display=":99", viewport=(1920, 1080))
EXP = {
  "assert_on_search_page": "land on the Customer search console",
  "enter_phone":           "type phone (+first name) into Mobile-phone, submit",
  "retry_on_home_phone":   "if mobile miss, retry under Home phone",
  "classify_landing":      "landing = details | results | search",
  "verify_result_set":     "exactly one result before opening a row",
  "read_match":            "read customer name via OCR + tolerant name-match",
}
final = pl.run_traced("search_subgraph", build_search_graph(),
                      {"phone": phone, "expected_name": None, "page": page},
                      expectations=EXP)
print(f"[graph] found={final.get('found')} customer={final.get('customer')!r}")
