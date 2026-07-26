#!/usr/bin/env python3
"""LIVE no-money validation of the pre-post duplicate gate (WININ-001 / C1). P2.

Replays today's (PR) oracle through `pre_post_sync` -> `check_no_duplicate` on the
warm :99 IWCS session and asserts the gate REFUSES already-posted deposits and
PASSES the genuinely-outstanding ones. Money CANNOT move: no post node is built and
`WININ_EXECUTE_ENABLED` is forced false. Run inside the 8PM-6AM PR window
(`pre_post_sync` navigates the Citrix console). Exit 0 only if every verdict matched
the oracle.

  python ops/validate_prepost_gate.py
"""
import os
import sys
import json

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
os.environ["WININ_EXECUTE_ENABLED"] = "false"        # money can never move here
os.environ.setdefault("WININ_PREPOST_SYNC", "on")    # the gate under test
os.environ.setdefault("WININ_READ_BACKEND", "ocr")   # local OCR only, never vision
os.environ.setdefault("WININ_PROCESS_LEDGER", "on")


def main() -> int:
    from winin_worker.xvfb_page import XvfbPage
    from winin_worker.prepost_validate import build_oracle, run_validation

    page = XvfbPage(display=os.environ.get("WININ_DISPLAY", ":99"), viewport=(1920, 1080))
    day = os.environ.get("WININ_VALIDATE_DAY") or (sys.argv[1] if len(sys.argv) > 1 else None)
    items = build_oracle(day=day)
    if day:
        print(f"[validate] oracle day = {day} (PR)", flush=True)
    exp_refuse = sum(1 for i in items if i["expected"] == "refuse")
    exp_pass = sum(1 for i in items if i["expected"] == "pass")
    print(f"[validate] oracle: {len(items)} deposit(s) — {exp_refuse} expect REFUSE, "
          f"{exp_pass} expect PASS", flush=True)

    def _log(item, r):
        flag = "OK" if r["ok"] else "XX"
        print(f"  [{flag}] {r['phone']} ${r['amount']:.2f} exp={r['expected']:<7} "
              f"got={r['verdict']}" + (f"  ({r['reason'][:80]})" if r["reason"] else ""),
              flush=True)

    summary, _ = run_validation(items, page=page, on_result=_log)
    print("[validate] SUMMARY " + json.dumps(summary), flush=True)
    return 0 if summary["wrong"] == 0 and summary["total"] > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
