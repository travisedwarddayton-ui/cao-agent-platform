#!/usr/bin/env python3
"""LIVE unified deposit pipeline runner (sync + write).

Drains today's outstanding email deposits through deposit_pipeline: each is scanned
live against IWCS, already-posted ones are reconciled (synced), and genuinely-not
-there ones are POSTED — but ONLY when WININ_EXECUTE_ENABLED=true.

Default is SYNC-ONLY (no money): a dry run that classifies each deposit
reconciled / outstanding / needs_review / already. That is the L3 validation — run
it first, confirm the classification is right, THEN arm.

  python ops/deposit_pipeline_run.py [limit]                     # SYNC-ONLY (no money)
  WININ_EXECUTE_ENABLED=true python ops/deposit_pipeline_run.py 1  # ARMED: post up to 1

Assumes a warm :99 IWCS session. Fail-closed throughout (see deposit_pipeline):
a write fires only on a live-confirmed found + no-match read.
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
    from winin_worker.reconcile_run import build_queue
    from winin_worker.deposit_pipeline import run_pipeline_once, _in_write_window
    from winin_worker.deposit_subgraph import DEPOSIT_GRAPH

    # `execute` is the master arm; the pipeline ALSO gates each write on the PR
    # window, so outside 8PM-6AM PR this syncs even when armed. TIME is the gate.
    execute = os.environ.get("WININ_EXECUTE_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")
    in_win = _in_write_window()
    mode = ("WRITE (armed + in PR window)" if (execute and in_win)
            else "SYNC (armed, PR window CLOSED)" if execute
            else "SYNC-ONLY (not armed)")
    page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))
    store = IwcsLedgerStore()
    email_store = SportsbookEmailStore()
    reader = IwcsDepositReader(page=page)

    queue = build_queue(email_store, limit=limit)
    print(f"[pipeline] mode={mode} queue={len(queue)} item(s) (limit {limit})", flush=True)

    summary = {"total": 0, "reconciled": 0, "posted": 0, "outstanding": 0,
               "needs_review": 0, "already": 0, "error": 0}
    consec_err = 0
    for item in queue:
        state = {**item, "note": item.get("note") or "",
                 "reader": reader, "store": store, "email_store": email_store,
                 "deposit_graph": DEPOSIT_GRAPH, "page": page,
                 "execute_enabled": execute}
        try:
            out = run_pipeline_once(state)
        except Exception as err:
            out = {"outcome": "error", "error": str(err)}
        oc = out.get("outcome") or "error"
        summary["total"] += 1
        summary[oc] = summary.get(oc, 0) + 1
        print(f"  {item.get('phone')} ${item.get('amount_cents', 0)/100:.2f} -> {oc}"
              + (f" ref={out.get('posted_ref')}" if out.get("posted_ref") else "")
              + (f" ({out.get('error')})" if out.get("error") else ""), flush=True)
        if oc == "error":
            consec_err += 1
            if consec_err >= 5:
                print("[pipeline] 5 consecutive errors — stopping (session likely dead)", flush=True)
                break
        else:
            consec_err = 0
    print("[pipeline] SUMMARY " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
