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
import urllib.error
import urllib.request

WORKER = os.environ.get("WININ_SIDECAR_URL", "http://127.0.0.1:8130")
TOKEN = os.environ.get("WININ_SIDECAR_TOKEN", "")
MONGO_HELPER = os.environ.get("WININ_CUSTOMER_LIST_CMD", "")


def _http_detail(exc: Exception) -> str:
    """The `detail` FastAPI put in the body of a 4xx/5xx.

    `str(HTTPError)` is only "HTTP Error 404: Not Found", and the body is
    discarded when the exception is formatted. That body is the whole diagnosis:
    /ledger/sync raises 404 solely when the search graph did not land on the
    customer, and its detail carries the search error that says whether the
    account is genuinely absent from IWCS or the search box was left dirty by
    the previous customer. Logging the status alone made those two look
    identical, which is how a search-re-entrancy failure reads as "no such
    customer" for hours.
    """
    if not isinstance(exc, urllib.error.HTTPError):
        return ""
    try:
        body = exc.read().decode("utf-8", "replace").strip()[:500]
    except Exception:
        return ""
    if not body:
        return ""
    try:
        parsed = json.loads(body)
    except ValueError:
        return body
    detail = parsed.get("detail") if isinstance(parsed, dict) else None
    return str(detail) if detail else body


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


def lakehouse_customers(limit: int) -> list[dict]:
    """[{phone, name}] for the customers with OUTSTANDING deposits, coverage-first.

    This is the work list that matters: an unreconciled deposit email is a
    customer whose IWCS wallet we need mirrored. Ordering is deliberate —
    NEVER-SCRAPED customers come first, then least-recently-scraped — because the
    binding problem is blind spots, not staleness.

    Replaces the Mongo `winin_customers` source (2026-07-27). That collection
    holds 90 documents and the mirror held exactly 92 phones: the list WAS the
    ceiling. The real queue is 1,077 phones / 1,072 outstanding / $817,683, so
    the sync could never reach 92% of the customers it exists to serve. Reading
    the queue directly also removes the `docker exec` into the agents container
    and the Mongo/lakehouse split-brain.
    """
    import lancedb
    lake = os.environ.get("WININ_LAKEHOUSE_CAO",
                          "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
    db = lancedb.connect(lake)

    rows = (db.open_table("sportsbook_emails").search()
            .where("reconciled = false").limit(100_000).to_list())

    # DEFAULT SCOPE IS TODAY IN PUERTO-RICO TIME — the same window the Finance
    # ledger and the reconcile queue use (sportsbook_email_store._pr_today_utc_window,
    # whose docstring names it THE default scope). Reusing that one helper is what
    # keeps the three views agreeing; a second date calculation here would drift.
    #
    # Without this the work list was every unreconciled email ever: 1,072 phones /
    # 985 never scraped. At ~65 s per customer and 40 per tick that is a ~43-minute
    # batch holding the shared Citrix session lock, which starves the reconciler of
    # the very customers it needs TODAY. Today's queue is a handful, so a tick is
    # short and the session stays available. Set WININ_LEDGER_SYNC_SCOPE=all for a
    # deliberate historical backfill — that is an explicit decision, not the default.
    if os.environ.get("WININ_LEDGER_SYNC_SCOPE", "today").lower() != "all":
        from winin_worker.sportsbook_email_store import _pr_today_utc_window
        since_iso, until_iso = _pr_today_utc_window()
        rows = [r for r in rows
                if since_iso <= str(r.get("received_at") or "") < until_iso]
        print(f"ledger-sync: scope=today(PR) {since_iso} .. {until_iso}")
    else:
        print("ledger-sync: scope=ALL (explicit WININ_LEDGER_SYNC_SCOPE=all)")

    # newest first, so a tie between two never-scraped customers favours the one
    # with the freshest outstanding deposit
    rows.sort(key=lambda r: str(r.get("received_at") or ""), reverse=True)

    last_scrape: dict = {}
    try:
        for s in (db.open_table("iwcs_ledger_scrapes").search()
                  .limit(100_000).to_list()):
            ph = str(s.get("customer_phone") or "")
            at = float(s.get("at") or 0)
            if ph and at > last_scrape.get(ph, 0):
                last_scrape[ph] = at
    except Exception as e:                      # no scrape history yet -> all new
        print(f"scrape-history read failed ({e}); treating every customer as unscraped",
              file=sys.stderr)

    seen: dict = {}
    for r in rows:
        ph = "".join(ch for ch in str(r.get("phone") or "") if ch.isdigit())
        if len(ph) < 7 or ph in seen:
            continue
        seen[ph] = {"phone": ph, "name": r.get("customer_name"),
                    "_last": last_scrape.get(ph, 0.0)}
    ordered = sorted(seen.values(), key=lambda c: c["_last"])   # never-scraped (0) first
    never = sum(1 for c in ordered if not c["_last"])
    print(f"ledger-sync: {len(ordered)} outstanding customer(s), {never} never scraped; "
          f"taking {min(limit, len(ordered))}")
    return [{"phone": c["phone"], "name": c["name"]} for c in ordered[:limit]]


def customers() -> list[dict]:
    """[{phone, name}] for the sync, from the lakehouse outstanding queue.
    Overridable via a JSON file at WININ_CUSTOMER_LIST (list of {phone,name}) for
    the on-login targeted sync; falls back to Mongo only if the lakehouse read
    fails, so a lakehouse hiccup degrades instead of stopping the sync."""
    override = os.environ.get("WININ_CUSTOMER_LIST")
    if override and os.path.exists(override):
        return json.load(open(override))
    try:
        return lakehouse_customers(int(os.environ.get("WININ_LEDGER_SYNC_MAX", "40")))
    except Exception as e:
        print(f"lakehouse customer-list failed ({e}); falling back to Mongo",
              file=sys.stderr)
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
    ok = fail = busy = 0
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
            # 503 is the display lock saying "another driver has the screen". That
            # is CORRECT serialisation, not a failure of this customer — there is
            # exactly one Citrix session and /verify, /deposit and this sync all
            # need it. Counting it as a failure made a contended tick report
            # `ok=0 fail=8`, which reads as a broken sync when nothing is broken,
            # and buried the real failures in the noise.
            #
            # Measured 2026-07-28: 119 x 503 against 45 x 200 on this endpoint,
            # with 84% of all lock contention owned by app-driven /verify. Nothing
            # is lost by deferring — the customer is still unreconciled, so the
            # next tick picks them up. Give the screen up rather than spending the
            # rest of the batch queueing behind it.
            if "503" in str(e):
                print(f"  {phone}: display busy — deferred to next tick")
                busy += 1
                break
            print(f"  {phone}: sync failed ({e})")
            fail += 1
    print(f"ledger-sync done: ok={ok} fail={fail} deferred={busy}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
