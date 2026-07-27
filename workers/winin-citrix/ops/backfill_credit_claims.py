#!/usr/bin/env python3
"""M-3 backfill: make every already-reconciled deposit CLAIM its IWCS credit.

The problem
===========
`reconciled_ref` exists in two formats. The RPA writes `row_key` ("phone:txn") and
also marks the credit `is_reconciled='finished'`. A one-off batch run of
`sportsbook-analytics/reconcile.py` on 2026-07-25 19:00 wrote the bare
`transaction_id` and marked NOTHING on the ledger side.

`reconcile_reader._read_candidates` offers any credit whose `is_reconciled` is not
'finished'. So ~332 credits are referenced by a reconciled email yet still on
offer to the matcher. The damage is not a double POST — the write leg is never
reached on a match — it is a false "already done": deposit B matches a credit that
belongs to deposit A, B is flipped reconciled, and B's real money is never posted.
A customer does not get paid and the queue reports success.

What this does
==============
For every reconciled email carrying a ref:
  * "phone:txn"  -> already canonical
  * bare "txn"   -> resolve against iwcs_ledger.transaction_id to its row_key
Then mark that credit 'finished' and rewrite the email's ref to the row_key, so
one format and one claim path survive.

Safety
======
DRY RUN by default: prints every pairing and writes nothing. Refuses any ref that
resolves to more or fewer than exactly one ledger row — an ambiguous claim is left
for a human, never guessed. Additive only: sets a state and rewrites a ref, never
deletes (lakehouse no-drop rule).

    python ops/backfill_credit_claims.py            # dry run, review the output
    python ops/backfill_credit_claims.py --apply    # write
"""
from __future__ import annotations

import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))), "src"))

LAKE = os.environ.get("WININ_LAKEHOUSE_CAO",
                      "/mnt/projects/Deathstar-Lakehouse/lance/CAO")


def main() -> int:
    apply = "--apply" in sys.argv
    import lancedb

    # No pandas in the worker venv — LanceDB's native dict output is enough here
    # and avoids adding a dependency to the money path.
    db = lancedb.connect(LAKE)
    ledger = db.open_table("iwcs_ledger").search().limit(1_000_000).to_list()
    emails = db.open_table("sportsbook_emails").search().limit(1_000_000).to_list()

    # transaction_id -> row_key, and the set of keys that already exist
    by_txn: dict[str, list[str]] = defaultdict(list)
    for r in ledger:
        by_txn[str(r.get("transaction_id"))].append(str(r.get("row_key")))
    known_keys = {str(r.get("row_key")) for r in ledger}
    state_of = {str(r.get("row_key")): str(r.get("is_reconciled")) for r in ledger}

    done = [e for e in emails if e.get("reconciled") and e.get("reconciled_ref")]

    canonical, to_fix, ambiguous, unresolved = [], [], [], []
    for e in done:
        ref, mid = str(e["reconciled_ref"]), e.get("message_id")
        if ":" in ref:
            if state_of.get(ref) != "finished":
                to_fix.append((mid, ref, ref, "row_key ref, credit not claimed"))
            else:
                canonical.append(ref)
            continue
        keys = by_txn.get(ref, [])
        if len(keys) == 1:
            rk = keys[0]
            if state_of.get(rk) != "finished":
                to_fix.append((mid, ref, rk, "txn-only ref -> row_key"))
            else:
                canonical.append(rk)
        elif len(keys) > 1:
            ambiguous.append((mid, ref, keys))
        else:
            unresolved.append((mid, ref))

    print(f"reconciled emails with a ref : {len(done)}")
    print(f"  already canonical + claimed : {len(canonical)}")
    print(f"  TO FIX (claim the credit)   : {len(to_fix)}")
    print(f"  ambiguous (refusing)        : {len(ambiguous)}")
    print(f"  unresolved (no such txn)    : {len(unresolved)}")

    if ambiguous:
        print("\nAMBIGUOUS — one transaction_id maps to several ledger rows; a human "
              "must decide. Nothing is written for these:")
        for mid, ref, keys in ambiguous[:20]:
            print(f"  msg={mid} ref={ref} -> {keys}")
    if unresolved:
        print("\nUNRESOLVED — the email claims a credit that is not in the mirror "
              "(scrape it, then re-run):")
        for mid, ref in unresolved[:20]:
            print(f"  msg={mid} ref={ref}")

    if to_fix:
        print(f"\nfirst 15 of {len(to_fix)} pairings to write:")
        for mid, ref, rk, why in to_fix[:15]:
            print(f"  msg={mid}  {ref!r} -> {rk!r}   ({why})")

    if not apply:
        print("\nDRY RUN — nothing written. Re-run with --apply once the pairings "
              "above look right.")
        return 0
    if not to_fix:
        print("\nnothing to do.")
        return 0

    from winin_worker.iwcs_ledger_store import IwcsLedgerStore
    from winin_worker.sportsbook_email_store import SportsbookEmailStore
    store, estore = IwcsLedgerStore(), SportsbookEmailStore()

    keys = sorted({rk for _, _, rk, _ in to_fix if rk in known_keys})
    n = store.set_reconciled(keys, "finished")
    print(f"\nmarked {len(keys)} credit(s) finished (store reported {n})")

    rewritten = 0
    for mid, ref, rk, _ in to_fix:
        if ref != rk:
            rewritten += estore.mark_reconciled(mid, rk)
    print(f"rewrote {rewritten} email ref(s) to row_key form")
    print("re-run without --apply to confirm TO FIX is now 0")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
