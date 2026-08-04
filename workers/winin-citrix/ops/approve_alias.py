#!/usr/bin/env python3
"""Record an operator-confirmed alternate name for ONE customer account.

THIS IS THE WRITER THAT DID NOT EXIST.

`operatorOverrides.nameVariant` has been read by src/winin/approve-and-execute.ts
since it was written, unlocked by an audit entry with
reasonCode='manual_override_name_variant'. Grepping the whole repo for that
string returns three hits: a type comment, an explanatory comment, and the read.
No endpoint, no UI, no code path ever produced it — so the escape hatch designed
for exactly this case has never once fired, and an operator's approval of a
legitimate name variant had no route to the money path.

Usage
-----
    python ops/approve_alias.py --phone 7876886948 \
        --alias "Jose Yandel" \
        --approved-by travis \
        --reason "IWCS account email yandeltorres50@icloud.com is identical to the
                  ATH sender email; IWCS username yantorres; 'yan' is his middle
                  name Yandel. Same person, different given name in each system."

    python ops/approve_alias.py --phone 7876886948 --list
    python ops/approve_alias.py --phone 7876886948 --alias "Jose Yandel" --revoke

What it does NOT do
-------------------
It moves no money and approves no deposit. It records ONE fact — "this account is
also known by this name" — scoped to one phone number. The deposit still has to
clear every other gate: compliance, duplicate check, idempotency claim,
strict-zero and confirm-net.

`--approved-by` and `--reason` are mandatory. An alias relaxes the identity gate
for an account, so it must be attributable to a person and carry the evidence
they acted on. Do not record an alias just because IWCS showed a different name:
that is the mismatch the gate exists to catch.
"""
from __future__ import annotations

import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--phone", required=True)
    ap.add_argument("--alias", help="the name IWCS renders for this account")
    ap.add_argument("--approved-by", help="who is confirming this (a person)")
    ap.add_argument("--reason", help="the evidence — email/username/document match")
    ap.add_argument("--revoke", action="store_true", help="stop honouring an alias")
    ap.add_argument("--list", action="store_true", help="show live aliases and exit")
    a = ap.parse_args()

    from winin_worker.customer_alias_store import get_alias_store
    store = get_alias_store()

    if a.list:
        rows = store.aliases_for(a.phone)
        if not rows:
            print(f"no live aliases for {a.phone}")
            return 0
        for r in rows:
            print(f"  {r.get('alias')!r}\n"
                  f"      approved_by : {r.get('approved_by')}\n"
                  f"      at          : {r.get('at')}\n"
                  f"      reason      : {r.get('reason')}")
        return 0

    if not a.alias:
        ap.error("--alias is required unless --list")

    if a.revoke:
        n = store.revoke(phone=a.phone, alias=a.alias)
        print(f"{'revoked' if n else 'nothing to revoke'}: {a.alias!r} for {a.phone}")
        return 0 if n else 1

    if not a.approved_by or not a.reason:
        ap.error("--approved-by and --reason are mandatory: an alias relaxes the "
                 "identity gate for this account and must be attributable")

    n = store.record(phone=a.phone, alias=a.alias,
                     approved_by=a.approved_by, reason=a.reason)
    if not n:
        print("REFUSED — see the log line above", file=sys.stderr)
        return 1
    print(f"recorded alias {a.alias!r} for {a.phone}, approved by {a.approved_by}")
    print("the identity gate will now accept this name FOR THIS ACCOUNT ONLY;")
    print("every other money gate still applies.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
