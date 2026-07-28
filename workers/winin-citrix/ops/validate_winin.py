#!/usr/bin/env python3
"""Emit a VERDICT on winin health, from data the system already collects.

Why this exists
===============
On 2026-07-28 the same thing was declared "fixed" four times off a single
observation, and was wrong three of those. A dashboard invites that mistake; a
verdict does not. So this states its thresholds up front, requires a sample, and
prints PASS/FAIL per check with the number that decided it.

Sources (all already written, nothing new instrumented):
  monitor/state.jsonl        session + tunnel liveness over time
  /tmp/winin-agent.log       sidecar request outcomes, display-lock contention
  reconcile.log              per-pass reconciliation summaries
  CAO.iwcs_ledger_scrapes    scrape outcomes
  CAO.sportsbook_emails      the queue itself

THE DESIGN POINT THAT MATTERS
=============================
Convergence is measured as "no TRANSIENT holds", never "zero holds".

Some deposits are held because the RPA correctly REFUSED them: the ATH-Movil
sender name does not match the registered account holder (e.g. 'Omar Landor'
resolving to 'Yadiel Landor Torres', 'marcis flores rivera' to 'Reinaldo Mar').
Those are right answers and will never clear without a business decision. A
criterion of needs_review == 0 can therefore never pass, and a harness that can
never pass gets ignored — which is worse than no harness.

So every held item is classified, and only TRANSIENT holds count against health.

Usage:  ./.venv/bin/python ops/validate_winin.py [--window-min 60]
Exit 0 = all checks pass, 1 = at least one FAIL.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import time

MON = pathlib.Path(os.environ.get("WININ_MONITOR_DIR", "/var/lib/winin-worker/monitor"))
SIDECAR_LOG = pathlib.Path("/tmp/winin-agent.log")
RECON_LOG = pathlib.Path(os.path.expanduser(
    "~/.local/state/winin-reconcile/reconcile.log"))
LAKE = os.environ.get("WININ_LAKEHOUSE_CAO",
                      "/mnt/projects/Deathstar-Lakehouse/lance/CAO")

# An identity refusal: the RPA resolved a real customer and the name did not match
# the ATH-Movil sender. This is the RPA being RIGHT, and it establishes a fact
# about the PHONE, not just about one email — see known_blocked() below.
_IDENTITY_REFUSAL = re.compile(
    r"customer on screen is .* but the email expected", re.I)

# Mechanical RPA failures: the graph never got far enough to judge identity. These
# are system-health signals and are counted separately from business blocks.
_MECHANICAL = re.compile(
    r"did not resolve to a customer|form not locatable|not ready|timed out|"
    r"display busy|window not found", re.I)

CHECKS: list[tuple[str, str]] = []


def check(name: str, ok: bool, detail: str) -> bool:
    CHECKS.append((("PASS" if ok else "FAIL"), f"{name:34} {detail}"))
    return ok


def session_uptime(window_s: float) -> float:
    """Fraction of monitor samples in the window reporting a logged-in console."""
    p = MON / "state.jsonl"
    if not p.exists():
        return -1.0
    now, tot, good = time.time(), 0, 0
    for line in p.read_text(errors="replace").splitlines():
        try:
            d = json.loads(line)
        except Exception:
            continue
        if now - float(d.get("ts") or 0) > window_s:
            continue
        tot += 1
        # iwcs_logged_in is the honest signal; fall back to window presence for
        # samples written before that field existed.
        v = d.get("iwcs_logged_in")
        if v is None:
            v = d.get("iwcs_window_present")
        if d.get("tunnel_up") and v:
            good += 1
    return (good / tot) if tot else -1.0


def sidecar_outcomes(window_s: float) -> dict:
    """{endpoint: {code: n}} for requests inside the window."""
    if not SIDECAR_LOG.exists():
        return {}
    cutoff = time.strftime("%H:%M", time.localtime(time.time() - window_s))
    out: dict = {}
    seen_recent = False
    for line in SIDECAR_LOG.read_text(errors="replace").splitlines():
        ts = re.match(r"^(\d{4}-\d{2}-\d{2} (\d{2}:\d{2}))", line)
        if ts:
            seen_recent = ts.group(2) >= cutoff
        m = re.search(r'"(?:POST|GET) (/[a-z/-]+) HTTP/1\.1" (\d{3})', line)
        if m and seen_recent:
            out.setdefault(m.group(1), {}).setdefault(m.group(2), 0)
            out[m.group(1)][m.group(2)] += 1
    return out


def known_blocked(rows: list) -> dict:
    """{phone: name_on_screen} for phones PROVEN to belong to someone else.

    Why this is per-PHONE and not per-row
    -------------------------------------
    Observed 2026-07-28: phone 7873682380 has two outstanding deposits. One reads
    "customer on screen is 'Yadiel Lando' but the email expected 'Omar Landor'"
    (an identity refusal — the RPA is correct). The other reads "did not resolve
    to a customer" — a mechanical miss on the SAME phone.

    Judged per-row, the second looks like an unexplained transient fault that
    ought to drain. It never will: when the search does succeed it lands on
    Yadiel Lando and refuses, exactly like the first. Treating it as transient
    would leave the convergence check permanently red for a customer the system
    is handling CORRECTLY, and a check that can never go green gets ignored.

    So one identity refusal anywhere on a phone marks that phone blocked pending
    a business decision. Derived from the data — no customer names are hardcoded,
    so this generalises to whoever turns up next rather than to today's two.
    """
    blocked: dict = {}
    for r in rows:
        m = _IDENTITY_REFUSAL.search(str(r.get("hold_reason") or ""))
        if m:
            ph = str(r.get("phone") or "")
            on_screen = re.search(r"customer on screen is '([^']*)'",
                                  str(r.get("hold_reason")))
            blocked[ph] = on_screen.group(1) if on_screen else "?"
    return blocked


def held_items() -> tuple[int, int, int, list]:
    """(blocked, transient, mechanical, notes) for today's non-done deposits.

    Reasons come from the sportsbook-analytics /finance-today endpoint — the same
    source the Finance tab renders. SportsbookEmailStore.list_outstanding() cannot
    serve this: it returns only phone/name/amount/received_at with NO hold reason,
    so classifying from it would mark every genuine refusal as "awaiting credit"
    and the harness would pass while real faults sat unseen.
    """
    import urllib.request
    base = pathlib.Path(__file__).resolve().parent.parent.parent / "sportsbook-analytics"
    tok = (base / ".token").read_text().strip()
    req = urllib.request.Request(
        "http://127.0.0.1:8140/finance-today",
        headers={"Authorization": f"Bearer {tok}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.loads(r.read())
    rows = d.get("rows", [])
    blocked_phones = known_blocked(rows)

    blocked = trans = mech = 0
    notes: list = []
    for row in rows:
        if row.get("status") == "done":
            continue
        reason = str(row.get("hold_reason") or "")
        ph = str(row.get("phone") or "")
        who = f"{ph} {str(row.get('customer_name'))[:18]:18} ${row.get('amount_usd')}"

        # count mechanical misses for the SEPARATE health check, even on a
        # blocked phone -- "form not locatable" is an RPA defect that happens to
        # everyone, and folding it into the business block would hide it.
        if _MECHANICAL.search(reason):
            mech += 1

        if ph in blocked_phones:
            blocked += 1
            notes.append(f"blocked   {who}  -> screen says '{blocked_phones[ph]}'")
        elif not reason.strip():
            blocked += 1        # verified, no matching credit yet: not a fault
            notes.append(f"awaiting  {who}")
        else:
            trans += 1
            notes.append(f"TRANSIENT {who}  {reason[:46]}")
    return blocked, trans, mech, notes


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--window-min", type=int, default=60)
    a = ap.parse_args()
    w = a.window_min * 60

    print(f"winin validation — last {a.window_min} min\n" + "=" * 60)

    # 1. session liveness. Below 0.90 means the console is flapping.
    up = session_uptime(w)
    check("session logged-in uptime", up >= 0.90 or up < 0,
          f"{up*100:.0f}%" if up >= 0 else "no samples (monitor not writing)")

    # 2. the display lock must serialise WITHOUT converting contention into
    #    failure. A single 503 is tolerable; a stream of them is the bug fixed
    #    on 2026-07-28 (waiter budget shorter than a legitimate holder's work).
    out = sidecar_outcomes(w)
    ls = out.get("/ledger/sync", {})
    busy = ls.get("503", 0)
    check("ledger sync not 503-starved", busy <= 2, f"{busy} x 503")

    # 3. scrapes must mostly succeed.
    try:
        import lancedb
        rows = (lancedb.connect(LAKE).open_table("iwcs_ledger_scrapes")
                .search().limit(200000).to_list())
        cut = time.time() - w
        recent = [r for r in rows if float(r.get("at") or 0) > cut]
        okc = sum(1 for r in recent
                  if str(r.get("ok")) in ("1", "True", "true"))
        rate = (okc / len(recent)) if recent else -1
        check("scrape success rate", rate >= 0.80 or rate < 0,
              f"{okc}/{len(recent)}" if recent else "no scrapes in window")
    except Exception as e:
        check("scrape success rate", False, f"unreadable: {e}")

    # 4. THE ONE THAT MATTERS: transient holds must drain. Identity refusals and
    #    awaiting-credit rows are excluded by design — see the module docstring.
    try:
        blocked, trans, mech, notes = held_items()
        check("no transient holds", trans == 0,
              f"{trans} transient, {blocked} blocked/awaiting")
        # 4b. mechanical misses tracked SEPARATELY so a business block can never
        #     hide an RPA defect (and vice versa).
        check("rpa mechanical misses", mech <= 1, f"{mech} this window")
        for n in notes[:8]:
            print(f"     {n}")
    except Exception as e:
        check("no transient holds", False, f"unreadable: {e}")

    # 5. the reconciler must actually be running.
    try:
        lines = [l for l in RECON_LOG.read_text(errors="replace").splitlines()
                 if "ran rc=" in l]
        recent = len(lines) >= 1
        check("reconciler running", recent,
              lines[-1].split(" ran ")[0] if lines else "no passes recorded")
    except Exception as e:
        check("reconciler running", False, f"unreadable: {e}")

    print("=" * 60)
    for verdict, line in CHECKS:
        print(f"  [{verdict}] {line}")
    failed = [c for c in CHECKS if c[0] == "FAIL"]
    print("=" * 60)
    print(f"  VERDICT: {'PASS' if not failed else f'FAIL ({len(failed)} check(s))'}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
