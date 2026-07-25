#!/usr/bin/env python3
"""LIVE forward-reconcile runner (D1): drain the outstanding email queue against
the IWCS current state. Assumes a warm :99 IWCS session. READ-ONLY w.r.t. money —
it reconciles (flips is_reconciled + the email's reconciled flag); it never posts.

  python ops/reconcile_forward.py [limit]     # default 25

Wires the real adapters:
  queue  = SportsbookEmailStore.list_outstanding (recent, reconciled=false)
  reader = IwcsDepositReader (targeted search + scrape on :99, upserts iwcs_ledger)
  store  = IwcsLedgerStore (set_reconciled false->in_progress->finished)
Then reconcile_queue loops the reconcile subgraph per item and prints a summary.
"""
import os
import sys
import json

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
os.environ.setdefault("WININ_READ_BACKEND", "ocr")
os.environ.setdefault("WININ_PROCESS_LEDGER", "on")


def main() -> int:
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 25
    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.iwcs_ledger_store import IwcsLedgerStore
    from winin_worker.sportsbook_email_store import SportsbookEmailStore
    from winin_worker.reconcile_reader import IwcsDepositReader
    from winin_worker.reconcile_run import build_queue, reconcile_queue

    page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))
    store = IwcsLedgerStore()
    email_store = SportsbookEmailStore()
    reader = IwcsDepositReader(page=page, store=store)

    queue = build_queue(email_store, limit=limit)
    print(f"[reconcile] outstanding queue: {len(queue)} item(s) (limit {limit})", flush=True)

    def _log(item, out):
        print(f"  {item.get('message_id')} {item.get('phone')} ${item.get('amount_cents',0)/100:.2f} "
              f"-> {out.get('outcome')}"
              + (f" ({out.get('error')})" if out.get('error') else ""), flush=True)

    summary, _ = reconcile_queue(queue, reader, store, email_store, on_result=_log)
    print("[reconcile] SUMMARY " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
