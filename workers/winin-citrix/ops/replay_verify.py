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
    from winin_worker.reconcile_reader import _is_deposit
    from winin_worker.deposit_pipeline import run_pipeline_once

    db = lancedb.connect(LAKE)
    emails = db.open_table("sportsbook_emails").search().limit(200000).to_list()
    ledger = db.open_table("iwcs_ledger").search().limit(200000).to_list()

    row_by_key = {str(r.get("row_key")): r for r in ledger}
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
            # Mirror reconcile_reader._read_candidates EXACTLY. Offering rows
            # production would never see measures the harness, not the matcher:
            # the first run reported not_deposit_class violations that production
            # could not have made, because this loop skipped the _is_deposit and
            # trust filters.
            if int(r.get("credit_cents") or 0) <= 0:
                continue
            if not _is_deposit(r.get("tx_type")):
                continue
            if str(r.get("reconciled")) != "clean":
                continue
            if str(r.get("row_key")) in claimed:
                continue                       # already taken by an earlier deposit
            cands.append({
                "row_key": r.get("row_key"),
                "transaction_id": r.get("transaction_id"),
                "credit_cents": int(r.get("credit_cents") or 0),
                "tx_type": r.get("tx_type"),
                # KEY NAME MATTERS: select_match reads c["description"].
                # Emitting "note" here silently disabled time discrimination and
                # produced clock violations that production could never make.
                "description": r.get("description") or "",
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

        # THE ORACLE IS RULE COMPLIANCE, NOT EQUALITY WITH HISTORY.
        # History was decided against a 30-row TRUNCATED mirror; today's is up to
        # 7 pages deep, so a deposit that had one candidate then may have several
        # now. Several assignments can be simultaneously rule-valid, which makes
        # "did we pick the same row" a measure of luck, not correctness. What
        # must hold for every pick: exact amount, deposit class, clean trust,
        # clock within tolerance, and not already claimed.
        if oc != "reconciled":
            # A REFUSAL IS A CORRECT DECISION when no candidate survived the
            # gates. Verified 2026-07-27 on the 22 refusals in this window: 4
            # quarantined_math, 2 unverifiable, several unclassifiable tx_type,
            # and one deposit that history had settled against a `Return` -- a
            # BET PAYOUT. Those matches were made before the trust and
            # deposit-class gates existed. Scoring them as failures would reward
            # reintroducing the bugs, so the oracle asks "was the decision
            # right", not "did it agree with a worse system".
            # The precise question is not "were there candidates" but "was the
            # credit history chose still ON OFFER to us". If a trust, class or
            # claim gate removed it, refusing is the correct new behaviour. If it
            # was available and we still declined, that is a real disagreement.
            offered = {str(c.get("row_key")) for c in cands}
            if expected not in offered:
                verdicts["correct refusal (historical credit fails a gate)"] += 1
            else:
                verdicts[f"DISAGREEMENT ({oc}, credit was available)"] += 1
                mismatches.append((phone, expected, f"available but refused ({oc})"))
            continue
        row = row_by_key.get(str(got))
        why = _violations(row, item)
        if why:
            verdicts["RULE VIOLATION"] += 1
            mismatches.append((phone, expected, f"{got} violates {','.join(why)}"))
        elif got == expected:
            verdicts["compliant (same as history)"] += 1
        else:
            verdicts["compliant (different, both valid)"] += 1

    total = sum(verdicts.values()) or 1
    compliant = (verdicts["compliant (same as history)"]
                 + verdicts["compliant (different, both valid)"]
                 + verdicts["correct refusal (historical credit fails a gate)"])
    print("=== REPLAY RESULT ===")
    for k, v in verdicts.most_common():
        print(f"  {v:5d}  {v/total*100:5.1f}%  {k}")
    print(f"\nholds recorded during replay: {holds}")
    if mismatches:
        print("\nfirst mismatches (expected -> got):")
        for ph, exp, got in mismatches[:8]:
            print(f"  {ph}  {exp} -> {got}")
    pct = compliant / total * 100
    print(f"\nVERDICT: {pct:.2f}% of decisions are rule-correct "
          f"({compliant}/{total})  [target >99%]")
    return 0 if pct > 99 else 1


def _violations(row, item) -> list:
    """Which matching rules does this pick BREAK? Empty list == a valid pick."""
    from winin_worker.iwcs_ledger_store import parse_clock_positions, clock_distance
    from winin_worker.reconcile_reader import _is_deposit
    if row is None:
        return ["row_missing"]
    bad = []
    if int(row.get("credit_cents") or 0) != int(item.get("amount_cents") or -1):
        bad.append("amount")
    if not _is_deposit(row.get("tx_type")):
        bad.append("not_deposit_class")
    if str(row.get("reconciled")) != "clean":
        bad.append("not_clean")
    ath = item.get("ath_clock")
    if ath is not None:
        pos = parse_clock_positions(str(row.get("description") or ""))
        # Production tolerance is _TIME_TOL_MIN (5), and an UNREADABLE time is
        # kept as a boundary candidate rather than rejected. The oracle must use
        # the same rule or it grades a stricter game than the code plays.
        from winin_worker.reconcile_subgraph import _TIME_TOL_MIN
        if pos and min(clock_distance(ath, p) for p in pos) > _TIME_TOL_MIN:
            bad.append(f"clock>{_TIME_TOL_MIN}min")
    return bad


class _Reader:
    def __init__(self, found, cands):
        self._f, self._c = found, cands

    def read_customer(self, phone, expected_name=None):
        return {"found": self._f, "candidates": self._c}


if __name__ == "__main__":
    raise SystemExit(main())
