"""READ-ONLY: measure today's IWCS numbers for a few deposit customers and compare
to the graph's decision. Drives search + ledger-scrape subgraphs against the warm
:99 session. NO deposit, NO write — pure read + reconcile."""
import sys, json
from winin_worker.xvfb_page import XvfbPage
from winin_worker.search_subgraph import build_search_graph
from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph

PHONES = sys.argv[1:] or ["7873824307", "9392268877", "9395394156"]
page = XvfbPage(display=":99", viewport=(1920, 1080))
search = build_search_graph()
scrape = build_ledger_scrape_graph()

for phone in PHONES:
    print(f"\n===== {phone} =====")
    try:
        s = search.invoke({"phone": phone, "expected_name": None, "page": page})
        if not s.get("found"):
            print(f"  search: NOT FOUND ({s.get('error')})"); continue
        print(f"  customer: {s.get('customer')!r}  searched_field={s.get('searched_field')}")
        out = scrape.invoke({"phone": phone, "account": phone, "page": page,
                             "date_from": "", "max_pages": 6})
        if out.get("error"):
            print(f"  scrape error: {out['error']}"); continue
        rows = out.get("rows") or []
        deposits = [r for r in rows if "top" in str(getattr(r, "tx_type", "") or "").lower()]
        print(f"  rows={len(rows)} clean={out.get('clean')} quarantined={out.get('quarantined')} "
              f"top-up-credits={len(deposits)}")
        for r in deposits[:8]:
            print(f"    {getattr(r,'value_date','?')}  ${(int(getattr(r,'credit_cents',0) or 0))/100:.2f}  "
                  f"ref={getattr(r,'reference','?')}  by={getattr(r,'created_by_user','?')}  "
                  f"note={str(getattr(r,'description','') or '')[:40]!r}")
    except Exception as e:
        print(f"  EXC {type(e).__name__}: {e}")
print("\nDONE (read-only)")
