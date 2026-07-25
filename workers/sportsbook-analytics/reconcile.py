#!/usr/bin/env python3
"""D2 — Sportsbook deposit reconciliation engine (CAO lakehouse).

Matches each deposit REQUEST (Gmail -> sportsbook_emails) to the wallet CREDIT it
should have produced (IWCS -> iwcs_ledger), the way the operators do it by hand:

  KEY MODEL (validated on the data):
    - phone      = hard customer identity (effectively unique per person; name is
                   noisy — accents / casing / one-vs-two apellidos — so NOT a key)
    - amount     = transaction value (email amount == ledger credit)
    - date+time  = resolves which of a customer's deposits (ATH time in the ledger
                   `description` vs the email's received_at, both in PR local time)

  Each email is classified:
    reconciled     - matched 1:1 to a ledger credit  -> flip reconciled=true
    orphan_email   - IN the ledger's scraped window but NO matching credit (a real
                     exception: claimed-but-not-posted)
    unscraped      - OUTSIDE the ledger's coverage for that customer (not an
                     exception — the per-customer scrape hasn't reached it yet)
  And ledger credits with no matching email -> orphan_ledger (posted-not-emailed).

Write-back is non-destructive: merge_insert on message_id flips reconciled /
reconciled_ref / reconciled_at for confirmed matches only. Re-running as the scrape
deepens reconciles more; nothing is ever un-reconciled by coverage gaps.

Deliberately a plain deterministic module, not a LangGraph — there is no
generate/evaluate/refine loop to model, so a graph would be fake decomposition.
"""
from __future__ import annotations
import os, re, sys
from datetime import datetime, timezone
import lancedb, pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from analytics import _cat  # same tx_type categorizer the dashboard uses

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
DATE_TOL_DAYS = 1  # ATH notification vs IWCS posting can straddle a PR-midnight


def _digits(s):
    return re.sub(r"\D", "", str(s or ""))


def _vdate(s):
    m = re.search(r"(\d{2})/(\d{2})/(\d{4})", str(s or ""))
    return f"{m.group(3)}-{m.group(1)}-{m.group(2)}" if m else None


def _desc_minute(s):
    """Best-effort minute-of-day from an ATH time in the ledger description
    ('5:26pm', '12:11 PM', '07:31:34', '4:38'). None if unparseable (tie-break only)."""
    s = str(s or "")
    m = re.search(r"(\d{1,2}):(\d{2})(?::\d{2})?\s*([APap][Mm])?", s)
    if not m:
        return None
    h, mn, ap = int(m.group(1)), int(m.group(2)), (m.group(3) or "").lower()
    if ap == "pm" and h < 12: h += 12
    if ap == "am" and h == 12: h = 0
    return h * 60 + mn if 0 <= h < 24 and 0 <= mn < 60 else None


def load():
    db = lancedb.connect(LAKE)
    E = db.open_table("sportsbook_emails").to_pandas()
    L = db.open_table("iwcs_ledger").to_pandas()
    e = E[E.parse_ok == True].copy()
    e["ph"] = e.phone.map(_digits)
    e = e[e.ph.str.len() >= 10]
    dt = pd.to_datetime(e.received_at, utc=True, errors="coerce").dt.tz_convert("America/Puerto_Rico")
    e["d"] = dt.dt.strftime("%Y-%m-%d")
    e["minute"] = dt.dt.hour * 60 + dt.dt.minute
    e["amt"] = pd.to_numeric(e.amount_usd, errors="coerce").mul(100).round().astype("Int64")

    L = L.copy()
    L["cat"] = L.tx_type.map(_cat)
    dep = L[(L.cat == "DEPOSIT") & (L.credit_cents.fillna(0) > 0)].copy()
    dep["ph"] = dep.customer_phone.map(_digits)
    dep["d"] = dep.value_date.map(_vdate)
    dep["amt"] = dep.credit_cents.astype("Int64")
    dep["minute"] = dep.description.map(_desc_minute)
    dep = dep[dep.d.notna()]
    return db, E, e, dep


def reconcile(e: pd.DataFrame, dep: pd.DataFrame):
    """Per-customer greedy matcher. Returns (matches dict msg_id->txn_id, stats df)."""
    matches = {}                      # message_id -> ledger transaction_id
    cls = {}                          # message_id -> classification
    scraped = set(dep.ph.unique())
    win = dep.groupby("ph").d.agg(["min", "max"])
    used = set()                      # (ph, ledger index) already consumed

    for ph, ec in e.groupby("ph"):
        dc = dep[dep.ph == ph]
        if ph not in scraped or dc.empty:
            for mid in ec.message_id:
                cls[mid] = "unscraped"
            continue
        lo, hi = win.loc[ph, "min"], win.loc[ph, "max"]
        # iterate the customer's emails in time order for stable greedy assignment
        for _, em in ec.sort_values(["d", "minute"]).iterrows():
            mid = em.message_id
            if em.d is None or not (lo <= em.d <= hi):
                cls[mid] = "unscraped"
                continue
            cand = dc[(dc.amt == em.amt)
                      & (abs(pd.to_datetime(dc.d) - pd.to_datetime(em.d)).dt.days <= DATE_TOL_DAYS)]
            cand = cand[~cand.index.isin(used)]
            if len(cand) == 0:
                cls[mid] = "orphan_email"
            else:
                # tie-break by nearest ATH minute-of-day (fallback: first available)
                if len(cand) > 1 and pd.notna(em.minute):
                    cc = cand.copy()
                    cc["gap"] = cc.minute.map(lambda m: abs(m - em.minute) if pd.notna(m) else 9999)
                    pick = cc.sort_values("gap").index[0]
                else:
                    pick = cand.index[0]
                used.add(pick)
                matches[mid] = dep.loc[pick, "transaction_id"]
                cls[mid] = "reconciled"

    e2 = e.assign(cls=e.message_id.map(cls))
    orphan_ledger = int(len(dep[~dep.index.isin(used)
                                & dep.ph.isin(e2[e2.cls != "unscraped"].ph.unique())]))
    return matches, e2, orphan_ledger


def write_back(db, E: pd.DataFrame, matches: dict):
    if not matches:
        return 0
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    df = E.copy()
    m = df.message_id.isin(matches)
    df.loc[m, "reconciled"] = True
    df.loc[m, "reconciled_ref"] = df.loc[m, "message_id"].map(lambda x: str(matches[x]))
    df.loc[m, "reconciled_at"] = now
    db.open_table("sportsbook_emails").merge_insert("message_id") \
        .when_matched_update_all().when_not_matched_insert_all().execute(df)
    return int(m.sum())


def main():
    db, E, e, dep = load()
    matches, e2, orphan_ledger = reconcile(e, dep)
    vc = e2.cls.value_counts().to_dict()
    scraped_emails = e2[e2.cls != "unscraped"]
    rec = vc.get("reconciled", 0)
    oe = vc.get("orphan_email", 0)
    denom = max(len(scraped_emails), 1)
    rec_usd = e2[e2.cls == "reconciled"].amount_usd.sum()

    print("=== D2 reconciliation (email deposit <-> IWCS credit) ===")
    print(f"parsed deposit emails      : {len(e):,}")
    print(f"  reconciled (1:1 match)   : {rec:,}  (${rec_usd:,.0f})")
    print(f"  orphan_email (in-window) : {oe:,}   <- exceptions: claimed, no credit found")
    print(f"  unscraped (no ledger yet): {vc.get('unscraped',0):,}")
    print(f"orphan_ledger (credit, no email): {orphan_ledger:,}  <- posted-not-emailed")
    print(f"\nreconciliation rate WITHIN scraped window: {rec/denom*100:.1f}% ({rec:,}/{denom:,})")
    if "--write" in sys.argv:
        n = write_back(db, E, matches)
        print(f"\nwrote reconciled=true to {n:,} sportsbook_emails rows")
    else:
        print("\n(dry run — pass --write to flip reconciled in the lakehouse)")


if __name__ == "__main__":
    main()
