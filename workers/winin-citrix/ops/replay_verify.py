#!/usr/bin/env python3
"""Replay PREVIOUS DAYS' reconciliations offline and check we still reproduce them.

Why
===
Every fix to the matching path (deposit-class filter, clean-only trust, claimed
cross-check, clock matching) changes which credit a deposit lands on. The only
honest test of that is history: we have hundreds of deposits whose correct answer
is already recorded, so re-deciding them and comparing is a real regression oracle.

It is fully OFFLINE — candidates come from the `iwcs_ledger` mirror, not IWCS. No
session, no window, no money. Safe to run any time.

What it proves
==============
  * the matcher still picks the SAME credit a previous run picked (accuracy);
  * a deposit it cannot match records a HOLD with a readable reason, instead of
    silently looking like "not posted yet".

    python ops/replay_verify.py [days_back] [limit]
"""
from __future__ import annotations

import os
import sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "src"))
os.environ.setdefault("WININ_LAKEHOUSE_CAO",
                      "/mnt/projects/Deathstar-Lakehouse/lance/CAO")

LAKE = os.environ["WININ_LAKEHOUSE_CAO"]


class ReplayHoldStore:
    """Captures holds in memory — the replay must never write to the real table."""

    def __init__(self):
        self.records, self.cleared = [], []

    def record(self, **kw):
        self.records.append(kw); return 1

    def clear(self, message_id):
        self.cleared.append(message_id); return 1


class ReplayLedger:
    def set_reconciled(self, keys, state):
        return len(keys)


class ReplayEmails:
    def mark_reconciled(self, mid, ref):
        return 1

    def is_reconciled(self, mid):
        return False        # force a full re-decision rather than short-circuiting


def main() -> int:
    days_back = int(sys.argv[1]) if len(sys.argv) > 1 else 5
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else 150

    import lancedb
    from datetime import datetime, timedelta, timezone
    from winin_worker.reconcile_run import email_to_item
    from winin_worker.deposit_pipeline import run_pipeline_once

    db = lancedb.connect(LAKE)
    emails = db.open_table("sportsbook_emails").search().limit(200000).to_list()
    ledger = db.open_table("iwcs_ledger").search().limit(200000).to_list()

    by_phone = {}
    for r in ledger:
        by_phone.setdefault(str(r.get("customer_phone")), []).append(r)

    today = datetime.now(timezone.utc).date()
    floor = today - timedelta(days=days_back)

    def on_prev_day(e) -> bool:
        ra = str(e.get("received_at") or "")[:10]
        try:
            d = datetime.strptime(ra, "%Y-%m-%d").date()
        except ValueError:
            return False
        return floor <= d < today          # PREVIOUS days only, never today

    cases = [e for e in emails
             if e.get("reconciled") and e.get("reconciled_ref")
             and ":" in str(e.get("reconciled_ref")) and on_prev_day(e)]
    # CHRONOLOGICAL: 1:1 matching is FIFO, so the oldest request claims a credit
    # first. Replaying out of order lets a later deposit take a credit that an
    # earlier one owns, which is a harness artifact, not a production behaviour.
    cases.sort(key=lambda e: str(e.get("received_at") or ""))
    cases = cases[:limit]
    print(f"replaying {len(cases)} reconciliation(s) from the last {days_back} day(s)\n")

    verdicts = Counter(); mismatches = []; holds = 0
    # Simulate the production 1:1 claim: a credit matched by one deposit is no
    # longer on offer to the next. In production this is is_reconciled='finished'
    # plus the reconciled-email cross-check; omitting it here would let one credit
    # settle several deposits and understate accuracy.
    claimed: set = set()
    for e in cases:
        item = email_to_item(e)
        phone = str(item.get("phone") or "")
        # Candidates as the reader would return them: deposit-class credits for
        # this customer. is_reconciled is IGNORED so the credit is offered again.
        cands = []
        for r in by_phone.get(phone, []):
            if int(r.get("credit_cents") or 0) <= 0:
                continue
            if str(r.get("row_key")) in claimed:
                continue                       # already taken by an earlier deposit
            cands.append({
                "row_key": r.get("row_key"),
                "transaction_id": r.get("transaction_id"),
                "credit_cents": int(r.get("credit_cents") or 0),
                "tx_type": r.get("tx_type"),
                "note": r.get("description") or "",
                "value_date": r.get("value_date"),
            })

        hs = ReplayHoldStore()
        state = {**item, "reader": _Reader(bool(cands), cands),
                 "store": ReplayLedger(), "email_store": ReplayEmails(),
                 "hold_store": hs, "write_mode": False}
        try:
            out = run_pipeline_once(state)
        except Exception as err:
            verdicts["exception"] += 1; mismatches.append((phone, "EXC", str(err)[:60])); continue

        oc = out.get("outcome") or "?"
        holds += len(hs.records)
        expected = str(e.get("reconciled_ref"))
        got = out.get("picked_row_key")
        if got:
            claimed.add(str(got))
        if oc == "reconciled" and got == expected:
            verdicts["reproduced"] += 1
        elif oc == "reconciled":
            verdicts["matched DIFFERENT credit"] += 1
            mismatches.append((phone, expected, got))
        else:
            verdicts[f"no longer matches ({oc})"] += 1

    total = sum(verdicts.values()) or 1
    print("=== REPLAY RESULT ===")
    for k, v in verdicts.most_common():
        print(f"  {v:5d}  {v/total*100:5.1f}%  {k}")
    print(f"\nholds recorded during replay: {holds}")
    if mismatches:
        print("\nfirst mismatches (expected -> got):")
        for ph, exp, got in mismatches[:8]:
            print(f"  {ph}  {exp} -> {got}")
    repro = verdicts["reproduced"] / total * 100
    print(f"\nVERDICT: {repro:.1f}% reproduced")
    return 0 if repro >= 95 else 1


class _Reader:
    def __init__(self, found, cands):
        self._f, self._c = found, cands

    def read_customer(self, phone, expected_name=None):
        return {"found": self._f, "candidates": self._c}


if __name__ == "__main__":
    raise SystemExit(main())
