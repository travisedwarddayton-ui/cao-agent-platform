#!/usr/bin/env python3
"""5-minute ledger sync: refresh the IWCS ledger mirror for our deposit customers.

Read-only. Serial (the Citrix session is single-user): one customer at a time,
via the worker's /ledger/sync. Skips entirely unless the session is healthy, so
it never churns a cold/broken session. Also the target of the on-login initial
sync — the app can POST the same /ledger/sync per customer when the user logs in.

Customer list = distinct phones from our winin deposit records (the customers we
actually transact with), so we mirror the ledgers that matter for reconciliation
and double-post detection — not the whole IWCS book.
"""
import json, os, subprocess, sys, time
import urllib.request

WORKER = os.environ.get("WININ_SIDECAR_URL", "http://127.0.0.1:8130")
TOKEN = os.environ.get("WININ_SIDECAR_TOKEN", "")
MONGO_HELPER = os.environ.get("WININ_CUSTOMER_LIST_CMD", "")


def _post(path, body):
    req = urllib.request.Request(
        WORKER + path, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {TOKEN}"}, method="POST")
    with urllib.request.urlopen(req, timeout=280) as r:
        return json.loads(r.read())


def _get(path):
    req = urllib.request.Request(WORKER + path,
                                 headers={"Authorization": f"Bearer {TOKEN}"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def customers() -> list[dict]:
    """[{phone, name}] from winin deposit records. Overridable via a JSON file
    at WININ_CUSTOMER_LIST (list of {phone,name}) for the on-login targeted sync."""
    override = os.environ.get("WININ_CUSTOMER_LIST")
    if override and os.path.exists(override):
        return json.load(open(override))
    # Pull from the CAO agents container (holds the Mongo winin_customers).
    js = r'''const {MongoClient}=require("mongodb");(async()=>{const c=await MongoClient.connect(process.env.MONGO_URI);const d=c.db();const r=await d.collection("winin_customers").find({},{projection:{_id:0,phone:"$identity.phone",name:"$identity.canonicalName"}}).limit(500).toArray();console.log(JSON.stringify(r));await c.close();})().catch(e=>{console.error(e.message);process.exit(1)})'''
    try:
        out = subprocess.run(
            ["sudo", "docker", "exec", "cao-agent-platform-agents-1", "sh", "-lc",
             # Run from /app (its node_modules holds 'mongodb'); a script under
             # /tmp resolves modules from /tmp and dies with "Cannot find module".
             f"cd /app && cat > /tmp/_cl.cjs <<'X'\n{js}\nX\nNODE_PATH=/app/node_modules node /tmp/_cl.cjs; rm -f /tmp/_cl.cjs"],
            capture_output=True, text=True, timeout=60)
        line = [l for l in out.stdout.splitlines() if l.strip().startswith("[")]
        return json.loads(line[-1]) if line else []
    except Exception as e:
        print(f"customer-list error: {e}", file=sys.stderr)
        return []


def main() -> int:
    # Only run when the session is healthy (tunnel + worker up).
    try:
        h = _get("/healthz")
    except Exception as e:
        print(f"ledger-sync: worker unreachable ({e}) — skipping")
        return 0
    if not h.get("ok"):
        print("ledger-sync: worker not ok — skipping")
        return 0

    custs = customers()
    print(f"ledger-sync: {len(custs)} customer(s)")
    ok = fail = 0
    for c in custs:
        phone = "".join(ch for ch in str(c.get("phone", "")) if ch.isdigit())
        if len(phone) < 7:
            continue
        try:
            res = _post("/ledger/sync", {"phone": phone, "expected_name": c.get("name")})
            print(f"  {phone} {c.get('name')}: pages={res.get('pages')} "
                  f"rows={res.get('rows')} clean={res.get('clean')} q={res.get('quarantined')}")
            ok += 1
        except Exception as e:
            print(f"  {phone}: sync failed ({e})")
            fail += 1
    print(f"ledger-sync done: ok={ok} fail={fail}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
