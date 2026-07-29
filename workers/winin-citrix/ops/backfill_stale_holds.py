"""Clear holds that are refusals on deposits which have since SETTLED.

Retroactive half of a7ea399: mirror_reconcile now clears the hold when it links a
deposit, but it will never revisit the ones it already linked, so those records
stay false forever.

Derives its targets from the SOURCE OF TRUTH at run time — a hold is cleared only
when its email has reconciled=true AND a non-empty reconciled_ref (the id of the
actual IWCS credit). Never deletes: hold_store.clear() stamps cleared_at.
Idempotent; --apply required to write.
"""
import sys, json
sys.path.insert(0, "src")
from winin_worker.hold_store import get_hold_store
from winin_worker.sportsbook_email_store import SportsbookEmailStore

APPLY = "--apply" in sys.argv
hs = get_hold_store()
active = hs.active(limit=5000)

# Source of truth via the app's OWN accessor, not a side-channel read.
es = SportsbookEmailStore()
tbl = es._tbl()
rows = tbl.search().where("reconciled = true").limit(100000).to_list()
by_id = {r.get("message_id"): (True, str(r.get("reconciled_ref") or ""))
         for r in rows}

settled, genuine = [], []
for h in active:
    mid = str(h.get("message_id") or "")
    rec, ref = by_id.get(mid, (False, ""))
    (settled if (rec and ref) else genuine).append((h, ref))

print(f"uncleared holds        : {len(active)}")
print(f"  on SETTLED deposits  : {len(settled)}   <- false refusals, clearable")
print(f"  genuinely outstanding: {len(genuine)}   <- must survive untouched")
print()
for h, ref in settled:
    print(f"  CLEAR  {h['message_id']}  {h.get('phone')}  "
          f"${int(h.get('amount_cents') or 0)/100:>8.2f}  ref={ref}")
print()
for h, _ in genuine:
    print(f"  KEEP   {h['message_id']}  {h.get('phone')}  "
          f"${int(h.get('amount_cents') or 0)/100:>8.2f}  {str(h.get('reason'))[:44]}")

total = sum(int(h.get("amount_cents") or 0) for h, _ in settled)
print(f"\nfalsely refused money: ${total/100:.2f} across {len(settled)} deposits")

if not APPLY:
    print("\nDRY RUN — nothing written. Re-run with --apply to clear.")
    sys.exit(0)

n = 0
for h, _ in settled:
    n += hs.clear(str(h["message_id"]))
print(f"\ncleared {n} holds")
after = hs.active(limit=5000)
print(f"uncleared holds after : {len(after)} (expected {len(genuine)})")
kept = {str(x.get('message_id')) for x in after}
assert kept == {str(h['message_id']) for h, _ in genuine}, "WRONG ROWS TOUCHED"
print("verified: exactly the genuine refusals remain, none of them altered")
