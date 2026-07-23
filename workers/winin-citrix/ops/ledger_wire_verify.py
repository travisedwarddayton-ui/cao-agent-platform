"""Verify builder-instrumentation: a PLAIN .invoke() of the instrumented graph
logs every node (no run_traced)."""
import os, sys
os.environ["WININ_PROCESS_LEDGER"] = "on"
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
page = XvfbPage(display=":99", viewport=(1920, 1080))
g = build_search_graph()                                  # instrumented at build
final = g.invoke({"phone": sys.argv[1] if len(sys.argv)>1 else "7873824307",
                  "expected_name": None, "page": page})   # PLAIN invoke
print(f"found={final.get('found')} customer={final.get('customer')!r} "
      f"run_id={final.get('_run_id')} seq={final.get('_seq')}")
