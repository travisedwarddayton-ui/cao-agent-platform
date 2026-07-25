#!/usr/bin/env python3
"""Sportsbook LOB (PRGC) analyst core.

Reads the lakehouse (LanceDB **CAO** tenant) and computes the financial-analyst
metric set: top players, top revenue (house GGR = Stakes - Returns), biggest
losers, deposit trends. Materializes a snapshot row to CAO.sportsbook_lob_metrics
so the lakehouse holds the history; the always-on service.py serves the latest
compute to the dashboard.

Inputs (Deathstar-Lakehouse / CAO):
  sportsbook_emails  — deposit REQUESTS (ATH Movil notifications). COMPLETE 2026.
  iwcs_ledger        — actual wallet movements (Stake/Return/deposit/withdrawal),
                       per-customer OCR scrape. GROWING; every figure is coverage-
                       tagged so the partial ledger never reads as complete.
"""
from __future__ import annotations
import json, re, os
from datetime import datetime, timezone
import lancedb, pandas as pd

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
TOP_N = int(os.environ.get("SPORTSBOOK_TOP_N", "15"))


def _cat(t) -> str:
    t = (t if isinstance(t, str) else "").lower()
    if t.startswith("stake"):  return "STAKE"
    if t.startswith("return"): return "RETURN"
    if re.search(r"\b(wd|payment|shop|nuvei ach payment|down)\b", t): return "WITHDRAWAL"
    if "vou" in t or "grant" in t: return "VOUCHER"
    if re.search(r"movil|deposit|top-?up|account|\bdp\b|rept", t): return "DEPOSIT"
    return "OTHER"


def compute() -> dict:
    db = lancedb.connect(LAKE)
    E = db.open_table("sportsbook_emails").to_pandas()
    L = db.open_table("iwcs_ledger").to_pandas()

    # ---- deposits (complete, authoritative source of truth) ----
    ok = E[E.parse_ok == True].copy()
    ok["ph"] = ok.phone.astype(str).str.replace(r"\D", "", regex=True)
    ok = ok[ok.ph.str.len() >= 10]
    ok["day"] = ok.received_at.str[:10]
    ok["month"] = ok.received_at.str[:7]
    dep = ok.groupby("ph").agg(name=("customer_name", "first"),
                               deposits=("amount_usd", "sum"),
                               n_dep=("message_id", "count"),
                               first_day=("day", "min")).reset_index()
    dep_map = dep.set_index("ph")

    # ---- betting (from ledger, growing) ----
    L = L.copy()
    L["cr"] = L.credit_cents.fillna(0) / 100.0
    L["db"] = L.debit_cents.fillna(0) / 100.0
    L["cat"] = L.tx_type.map(_cat)
    L["ph"] = L.customer_phone.astype(str).str.replace(r"\D", "", regex=True)
    stake = L[L.cat == "STAKE"].groupby("ph").db.sum().rename("handle")
    ret = L[L.cat == "RETURN"].groupby("ph").cr.sum().rename("returns")
    wdr = L[L.cat == "WITHDRAWAL"].groupby("ph").db.sum().rename("withdrawals")
    bet = pd.concat([stake, ret, wdr], axis=1).fillna(0.0)
    bet["ggr"] = bet.handle - bet.returns              # house win = player net loss
    bet["hold_pct"] = (bet.ggr / bet.handle * 100).where(bet.handle > 0)
    bet = bet.reset_index()
    bet["name"] = bet.ph.map(lambda p: dep_map.name.get(p, "(unknown)"))

    scraped = set(L.ph.unique())
    total_players = int(dep.ph.nunique())

    def r2(v):
        try: return round(float(v), 2)
        except Exception: return 0.0

    def take(df, cols, n=TOP_N):
        out = []
        for _, row in df.head(n).iterrows():
            d = {}
            for c in cols:
                v = row[c]
                d[c] = int(v) if c == "n_dep" else (r2(v) if isinstance(v, (int, float)) else v)
            out.append(d)
        return out

    daily = ok.groupby("day").amount_usd.sum().reset_index()
    monthly = ok.groupby("month").agg(usd=("amount_usd", "sum"), n=("message_id", "count")).reset_index()
    dep["first_month"] = dep.first_day.str[:7]
    cohort = dep.groupby("first_month").ph.count().reset_index(name="new_players")

    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "lob": "Sportsbook", "regulator": "PRGC", "operator": "Winin (IGT PlaySports)",
        "coverage": {
            "deposits": "complete",
            "ledger_customers_scraped": len(scraped),
            "total_players": total_players,
            "ledger_coverage_pct": round(len(scraped) / max(total_players, 1) * 100, 1),
            "note": "Deposits are complete for 2026. Handle / returns / GGR grow as the per-customer ledger scrape fills in.",
        },
        "kpis": {
            "deposits_usd": r2(ok.amount_usd.sum()),
            "deposit_count": int(len(ok)),
            "active_players": total_players,
            "avg_deposit_usd": r2(ok.amount_usd.mean()),
            "handle_usd": r2(bet.handle.sum()),
            "returns_usd": r2(bet.returns.sum()),
            "ggr_usd": r2(bet.ggr.sum()),
            "hold_pct": round(float(bet.ggr.sum() / max(bet.handle.sum(), 1) * 100), 1),
            "withdrawals_usd": r2(bet.withdrawals.sum()),
            "bettors_in_ledger": int((bet.handle > 0).sum()),
        },
        "top_depositors": take(dep.sort_values("deposits", ascending=False),
                               ["name", "ph", "deposits", "n_dep"]),
        "biggest_losers": take(bet.sort_values("ggr", ascending=False),
                               ["name", "ph", "ggr", "handle", "returns", "hold_pct"]),
        "top_handle": take(bet.sort_values("handle", ascending=False),
                           ["name", "ph", "handle", "returns", "ggr"]),
        "deposit_daily": [{"day": d, "usd": r2(v)} for d, v in zip(daily.day, daily.amount_usd)],
        "deposit_monthly": [{"month": m, "usd": r2(u), "n": int(n)}
                            for m, u, n in zip(monthly.month, monthly.usd, monthly.n)],
        "new_players_by_month": [{"month": m, "new_players": int(n)}
                                 for m, n in zip(cohort.first_month, cohort.new_players)],
    }


def materialize(m: dict) -> None:
    """Append a snapshot row to the CAO lakehouse (history + serving fallback)."""
    db = lancedb.connect(LAKE)
    snap = {**{f"kpi_{k}": v for k, v in m["kpis"].items()},
            "generated_at": m["generated_at"],
            "ledger_coverage_pct": m["coverage"]["ledger_coverage_pct"],
            "payload_json": json.dumps(m)}
    df = pd.DataFrame([snap])
    try:
        db.open_table("sportsbook_lob_metrics").add(df)
    except Exception:
        db.create_table("sportsbook_lob_metrics", data=df)


if __name__ == "__main__":
    m = compute(); materialize(m)
    k, c = m["kpis"], m["coverage"]
    print(f"deposits ${k['deposits_usd']:,.0f}/{k['deposit_count']:,}/{k['active_players']}p  "
          f"GGR ${k['ggr_usd']:,.0f} hold {k['hold_pct']}%  ledger {c['ledger_coverage_pct']}%")
