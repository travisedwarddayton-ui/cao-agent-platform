#!/usr/bin/env python3
"""OBSERVE-MODE deposit dry run — proves the deposit leg fills correctly on a
real customer WITHOUT moving money.

Runs the real search + deposit LangGraphs against the warm IWCS session on :99,
with observe_only=True so the Save click is structurally unreachable (the graph
routes to END; the click node also refuses). No money can move. Nothing
persists — an un-submitted Adjust Balance form is discarded on navigation.

    VPNPID=$(docker inspect -f '{{.State.Pid}}' cao-agent-platform-winin-vpn-1)
    sudo nsenter --net=/proc/$VPNPID/ns/net -- sudo -u deathstar \
      env HOME=/var/lib/winin-worker DISPLAY=:99 .venv/bin/python \
      ops/observe_deposit.py 5555550100 "Test Customer" 50
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))


def main() -> int:
    phone = sys.argv[1] if len(sys.argv) > 1 else "5555550100"
    name = sys.argv[2] if len(sys.argv) > 2 else "Test Customer"
    amount = float(sys.argv[3]) if len(sys.argv) > 3 else 50.0

    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.search_subgraph import build_search_graph
    from winin_worker.deposit_subgraph import build_deposit_graph

    page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))

    # 1) Land on the customer's details page via the search graph (normalizes
    #    the window, finds by phone, verifies name + compliance).
    search = build_search_graph().invoke({
        "phone": phone, "expected_name": name, "page": page,
    })
    print("SEARCH " + json.dumps({
        "found": search.get("found"), "customer": search.get("customer"),
        "balance": search.get("balance"), "error": search.get("error"),
    }))
    if not search.get("found"):
        print(">>> search did not land on the customer — aborting dry run")
        return 1

    # 2) Fill the Adjust Balance form in OBSERVE mode — Save is never clicked.
    dep = build_deposit_graph().invoke({
        "phone": phone,
        "amount": amount,
        "note": f"ATH Movil OBSERVE {name}",
        "idempotency_key": f"OBSERVE-{phone}-{amount}",
        "page": page,
        "observe_only": True,
    })
    print("DEPOSIT_OBSERVE " + json.dumps({
        "observed": dep.get("observed"),
        "submitted": dep.get("submitted"),           # must be falsey
        "submit_dispatched": dep.get("submit_dispatched"),  # must be falsey
        "balance_before": dep.get("balance_before"),
        "tx_class": dep.get("_tx_class_value"),
        "tx_type": dep.get("_tx_type_value"),
        "window_normalized": dep.get("window_normalized"),
        "error": dep.get("error"),
    }))
    moved = bool(dep.get("submitted") or dep.get("submit_dispatched"))
    print(f">>> money-safety: Save clicked = {moved} (MUST be False)")
    return 0 if (dep.get("observed") and not moved) else 1


if __name__ == "__main__":
    raise SystemExit(main())
