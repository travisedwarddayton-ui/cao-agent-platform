"""OBSERVE-mode deposit via OCR: fills the Adjust-Balance form + runs the pre-commit
gate, then routes to END before the Save (no money moves). Verifies the WRITE-path
OCR reads (form-visible, class/type selects, confirmation) work. Logs every node."""
import os, sys
os.environ["WININ_PROCESS_LEDGER"] = "on"
os.environ.setdefault("WININ_READ_BACKEND", "ocr")
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
page = XvfbPage(display=":99", viewport=(1920, 1080))
phone = sys.argv[1] if len(sys.argv) > 1 else "7873824307"
s = build_search_graph().invoke({"phone": phone, "expected_name": None, "page": page})
print(f"[search] found={s.get('found')} customer={s.get('customer')!r}")
if not s.get("found"):
    sys.exit(0)
from winin_worker.deposit_subgraph import DEPOSIT_GRAPH   # built instrumented + ocr
final = DEPOSIT_GRAPH.invoke({
    "phone": phone, "amount": 0.37, "note": "OBSERVE OCR TEST (no post)",
    "external_ref": "OBSERVE-OCR", "idempotency_key": "WININ-20260723-observe37",
    "observe_only": True, "page": page, "submitted": False, "error": None})
print(f"[deposit-observe] observed={final.get('observed')} submitted={final.get('submitted')} "
      f"error={(final.get('error') or '')[:120]!r}")
