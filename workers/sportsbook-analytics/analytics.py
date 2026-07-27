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
import json, re, os, sys
from datetime import datetime, timezone
import lancedb, pandas as pd

LAKE = os.environ.get("CAO_LAKEHOUSE", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
TOP_N = int(os.environ.get("SPORTSBOOK_TOP_N", "15"))


def _cat(t) -> str:
    t = (t if isinstance(t, str) else "").lower()
    if t.startswith("stake"):  return "STAKE"
    if t.startswith("return"): return "RETURN"
    # "return" here means an ACCOUNT-level return (money back out), e.g.
    # 'Account return' / 'Account movil return'. A bare 'Return' is a BET PAYOUT
    # and is already caught by the startswith above, so this cannot swallow one.
    # Without it these fell through to DEPOSIT and disagreed with the worker's
    # single deposit classifier on 7 rows.
    if re.search(r"\b(wd|payment|shop|nuvei ach payment|down|return)\b", t): return "WITHDRAWAL"
    if "vou" in t or "grant" in t: return "VOUCHER"
    if re.search(r"movil|deposit|top-?up|account|\bdp\b|rept", t): return "DEPOSIT"
    return "OTHER"


def _r2(v):
    try: return round(float(v), 2)
    except Exception: return 0.0


def _s(v):
    try:
        return None if pd.isna(v) else str(v)
    except Exception:
        return None if v is None else str(v)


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


def ledger_view(limit: int = 500) -> dict:
    """Read CAO.iwcs_ledger into the {summary, rows} shape the dashboard's Ledger
    tab expects. Always-on lakehouse read — works even when the winin VPN sidecar
    is down (that sidecar can't read the lakehouse from its container anyway)."""
    db = lancedb.connect(LAKE)
    L = db.open_table("iwcs_ledger").to_pandas()
    n = len(L)
    def col(name, default=None):
        return L[name] if name in L.columns else pd.Series([default] * n)
    rec = col("reconciled")
    clean = int((rec == "clean").sum())
    quar = int((rec == "quarantined_math").sum())
    ours = int((col("is_ours", 0) == 1).sum())
    customers = int(col("customer_phone").nunique())
    last = None
    if "scraped_at" in L.columns and n:
        try: last = float(pd.to_numeric(L["scraped_at"], errors="coerce").max())
        except Exception: last = None
    sort_col = "scraped_at" if "scraped_at" in L.columns else "transaction_id"
    view = L.sort_values(sort_col, ascending=False).head(int(limit))
    def s(v):  return None if pd.isna(v) else str(v)
    def i(v):  return None if pd.isna(v) else int(v)
    rows = [{
        "transaction_id": i(r.get("transaction_id")), "value_date": s(r.get("value_date")),
        "tx_type": s(r.get("tx_type")), "reference": s(r.get("reference")),
        "ext_reference": s(r.get("ext_reference")),
        "debit_cents": i(r.get("debit_cents")), "credit_cents": i(r.get("credit_cents")),
        "current_balance_cents": i(r.get("current_balance_cents")),
        "reconciled": s(r.get("reconciled")), "is_ours": i(r.get("is_ours")) or 0,
    } for _, r in view.iterrows()]
    return {"summary": {"n": n, "clean": clean, "quarantined": quar, "ours": ours,
                        "customers": customers, "last_scrape_at": last}, "rows": rows}


def ingest_emails(rows: list) -> dict:
    """Insert new deposit emails into the sportsbook_emails ledger (the gmail
    ledger). INSERT-ONLY on message_id — an existing row (which may already be
    reconciled) is left untouched, so a re-run never clobbers reconciliation
    state. This is the lakehouse write behind the Gmail->ledger 3-min sync; the
    email content is immutable once received, so there is nothing to update.

    Each input row (from the TS fetcher): message_id, received_at, from_addr,
    to_addr, subject, source, customer_name, phone, amount_usd, parse_ok, reason.
    We derive amount_cents + stamp reconciled=false / ingested_at."""
    import pyarrow as pa
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    db = lancedb.connect(LAKE)
    tbl = db.open_table("sportsbook_emails")
    schema = tbl.schema

    norm = []
    for r in rows or []:
        mid = r.get("message_id")
        if not mid:
            continue
        amt = r.get("amount_usd")
        try:
            amt = float(amt) if amt is not None else None
        except (TypeError, ValueError):
            amt = None
        cents = int(round(amt * 100)) if amt is not None else None
        ph = r.get("phone")
        norm.append({
            "message_id": str(mid),
            "received_at": _s(r.get("received_at")) or None,
            "from_addr": _s(r.get("from_addr")) or None,
            "to_addr": _s(r.get("to_addr")) or None,
            "subject": _s(r.get("subject")) or None,
            "source": _s(r.get("source")) or None,
            "customer_name": _s(r.get("customer_name")) or None,
            "phone": (str(ph) if ph is not None and str(ph) != "" else None),
            "amount_usd": amt,
            "amount_cents": cents,
            "parse_ok": bool(r.get("parse_ok")),
            "reason": _s(r.get("reason")) or None,
            "reconciled": False,
            "reconciled_at": None,
            "reconciled_ref": None,
            "ingested_at": now,
        })
    if not norm:
        return {"received": 0, "inserted": 0, "total": tbl.count_rows()}

    before = tbl.count_rows()
    data = pa.Table.from_pylist(norm).cast(schema)   # conform to the ledger schema
    tbl.merge_insert("message_id").when_not_matched_insert_all().execute(data)
    after = tbl.count_rows()
    return {"received": len(norm), "inserted": int(after - before), "total": int(after)}


def finance_today() -> dict:
    """Finance ledger view = the gmail QUEUE (today's PR deposit requests) LEFT
    JOINed to the IWCS state. Base = today's gmail deposits (so unfinalized ones
    are INCLUDED — an IWCS-only view would miss them). done = reconciled to IWCS
    (a human posted it); outstanding = not yet finalized. The `reconciled` flag
    (set by the forward-reconcile RPA) is the materialized join.

    Queries only today's rows (not the full email table) — lean on memory."""
    from datetime import datetime, timedelta, timezone
    from zoneinfo import ZoneInfo
    pr = ZoneInfo("America/Puerto_Rico")
    today = datetime.now(pr).date()
    start = datetime(today.year, today.month, today.day, tzinfo=pr).astimezone(timezone.utc)
    end = start + timedelta(days=1)
    since, until = (start.strftime("%Y-%m-%dT%H:%M:%SZ"), end.strftime("%Y-%m-%dT%H:%M:%SZ"))

    db = lancedb.connect(LAKE)
    raw = db.open_table("sportsbook_emails").search().where(
        f"parse_ok = true AND received_at >= '{since}' AND received_at < '{until}'"
    ).limit(100000).to_list()

    rows = []
    for r in raw:
        done = bool(r.get("reconciled"))
        try:
            t = datetime.fromisoformat(str(r.get("received_at")).replace("Z", "+00:00")) \
                .astimezone(pr).strftime("%-I:%M %p")
        except Exception:
            t = ""
        rows.append({
            "message_id": r.get("message_id"), "customer_name": r.get("customer_name"),
            "phone": r.get("phone"), "amount_usd": _r2(r.get("amount_usd")),
            "time_pr": t, "received_at": r.get("received_at"), "source": r.get("source"),
            "status": "done" if done else "outstanding",
            "iwcs_ref": (r.get("reconciled_ref") or None) if done else None,
            "posted_by": None,
            "hold_reason": None,
        })

    # THIRD STATUS: needs_review. Until now this view derived status from ONE
    # boolean, so a deposit the bot REFUSED rendered identically to one that
    # simply had not been posted yet -- the status demanding attention looked the
    # most routine. Two consecutive cron ticks reported needs_review:2 then
    # outstanding:2 for the same deposits and the screen showed no difference.
    # Carlos asked for exactly this on the 2026-07-22 call: "These were just
    # rejected. Why were they rejected? Where can I see that?"
    try:
        db2 = lancedb.connect(LAKE)
        holds = {}
        try:
            for h in (db2.open_table("winin_deposit_holds").search()
                      .where("cleared_at = ''").limit(50000).to_list()):
                holds[str(h.get("message_id"))] = h
        except Exception:
            holds = {}          # table not created yet -> no holds, not an error
        for row in rows:
            h = holds.get(str(row.get("message_id")))
            if h and row["status"] != "done":
                row["status"] = "needs_review"
                row["hold_reason"] = h.get("reason")
    except Exception as err:      # visibility must never break the ledger view
        sys.stderr.write(f"finance_today: hold join failed: {err}\n")

    # Who posted each reconciled deposit — the IWCS "Created by user", joined from
    # iwcs_ledger by the matched transaction id (reconciled_ref = "phone:txn" or "txn").
    tids = {str(x["iwcs_ref"]).split(":")[-1] for x in rows if x.get("iwcs_ref")}
    ids = ",".join(t for t in tids if t.isdigit())
    if ids:
        try:
            led = db.open_table("iwcs_ledger").search().where(
                f"transaction_id IN ({ids})").limit(100000).to_list()
            by = {str(l.get("transaction_id")): (_s(l.get("created_by_user")) or None) for l in led}
            for x in rows:
                ref = x.get("iwcs_ref")
                if ref:
                    x["posted_by"] = by.get(str(ref).split(":")[-1])
        except Exception:
            pass

    rows.sort(key=lambda x: str(x.get("received_at") or ""), reverse=True)   # newest first
    # needs_review FIRST: a refusal is the only status that requires a human, so it
    # must not sit below routine unpaid rows.
    _ORDER = {"needs_review": 0, "outstanding": 1, "done": 2}
    rows.sort(key=lambda x: _ORDER.get(x["status"], 3))

    n = len(rows)
    done = sum(1 for x in rows if x["status"] == "done")
    review = sum(1 for x in rows if x["status"] == "needs_review")
    done_usd = round(sum(x["amount_usd"] for x in rows if x["status"] == "done"), 2)
    review_usd = round(sum(x["amount_usd"] for x in rows if x["status"] == "needs_review"), 2)
    total_usd = round(sum(x["amount_usd"] for x in rows), 2)
    return {
        "date_pr": today.strftime("%m/%d/%Y"),
        # needs_review is counted SEPARATELY, not folded into outstanding. Folding
        # them is what hid every refusal: the operator saw one number and could not
        # tell "not posted yet" from "the bot stopped because something is wrong".
        "summary": {"total": n, "done": done, "needs_review": review,
                    "outstanding": n - done - review,
                    "total_usd": total_usd, "done_usd": done_usd,
                    "needs_review_usd": review_usd,
                    "outstanding_usd": round(total_usd - done_usd - review_usd, 2)},
        "rows": rows,
    }


def iwcs_today() -> dict:
    """Finance tab = the IWCS ledger (source of truth) filtered to TODAY in Puerto
    Rico. is_reconciled (false|in_progress|finished, set by the RPA per row) drives
    done vs outstanding. Equality email<->ledger = all finished = no work left."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    today = datetime.now(ZoneInfo("America/Puerto_Rico")).strftime("%m/%d/%Y")
    db = lancedb.connect(LAKE)
    L = db.open_table("iwcs_ledger").to_pandas()
    L["vd"] = L.value_date.astype(str).str.extract(r"(\d{2}/\d{2}/\d{4})")[0]
    td = L[L.vd == today].copy()

    def c2(v):
        return None if pd.isna(v) else round(float(v) / 100.0, 2)
    rows = []
    order = {"false": 0, "in_progress": 1, "finished": 2}
    td["_o"] = td.is_reconciled.map(lambda s: order.get(str(s), 0))
    for _, r in td.sort_values(["_o", "value_date"]).iterrows():
        rows.append({
            "phone": _s(r.customer_phone), "account": _s(r.customer_account),
            "value_date": _s(r.value_date), "tx_type": _s(r.tx_type),
            "reference": _s(r.reference), "ext_reference": _s(r.ext_reference),
            "credit": c2(r.credit_cents), "debit": c2(r.debit_cents),
            "balance": c2(r.current_balance_cents),
            "is_reconciled": _s(r.is_reconciled) or "false",
        })
    vc = td.is_reconciled.astype(str).value_counts().to_dict()
    n = len(td)
    finished = int(vc.get("finished", 0))
    inprog = int(vc.get("in_progress", 0))
    return {
        "date_pr": today, "count": n,
        "summary": {"total": n, "finished": finished, "in_progress": inprog,
                    "outstanding": n - finished,
                    "reconciled_pct": round(finished / n * 100, 1) if n else 0.0},
        "rows": rows,
    }


def known_index() -> dict:
    """Lakehouse-grounded 'is this phone a known IWCS customer' index — the SINGLE
    source of truth the deposit flow should consult instead of the (down) Citrix
    worker + the stale 71-row Mongo mirror. Keyed by digits-only phone.

    confidence: confirmed (in iwcs_ledger OR has a reconciled deposit — proven in
    IWCS) | likely (repeat depositor, >=2 prior deposits) | new (first deposit) |
    unknown (no history). known_in_iwcs = confirmed or likely.
    """
    db = lancedb.connect(LAKE)
    E = db.open_table("sportsbook_emails").to_pandas()
    L = db.open_table("iwcs_ledger").to_pandas()
    lph = L.customer_phone.astype(str).str.replace(r"\D", "", regex=True)
    ledger_ct = lph.value_counts().to_dict()
    ok = E[E.parse_ok == True].copy()
    ok["ph"] = ok.phone.astype(str).str.replace(r"\D", "", regex=True)
    ok = ok[ok.ph.str.len() >= 10]
    g = ok.groupby("ph").agg(name=("customer_name", "first"),
                             total=("message_id", "count"),
                             reconciled=("reconciled", "sum"))
    idx = {}
    for ph, r in g.iterrows():
        lr = int(ledger_ct.get(ph, 0))
        rec = int(r["reconciled"] or 0)
        total = int(r["total"])
        if lr > 0 or rec > 0:
            conf, known, src = "confirmed", True, ("iwcs_ledger" if lr > 0 else "reconciled_deposit")
        elif total >= 2:
            conf, known, src = "likely", True, "repeat_depositor"
        elif total == 1:
            conf, known, src = "new", False, "first_deposit"
        else:
            conf, known, src = "unknown", False, "none"
        idx[ph] = {"phone": ph, "known_in_iwcs": known, "confidence": conf, "source": src,
                   "name": (None if not isinstance(r["name"], str) else r["name"]),
                   "ledger_rows": lr, "reconciled_deposits": rec, "total_deposits": total}
    return idx


def player_detail(phone: str) -> dict:
    """Per-player CEO drill-down: every deposit (Gmail) + every wallet transaction
    (IWCS), plus a P&L summary. Powers the click-to-expand on the biggest-losers
    leaderboard."""
    ph = re.sub(r"\D", "", str(phone or ""))
    db = lancedb.connect(LAKE)
    E = db.open_table("sportsbook_emails").to_pandas()
    L = db.open_table("iwcs_ledger").to_pandas()

    E["ph"] = E.phone.astype(str).str.replace(r"\D", "", regex=True)
    ed = E[(E.parse_ok == True) & (E.ph == ph)].copy().sort_values("received_at", ascending=False)
    name = None
    if len(ed) and ed.customer_name.notna().any():
        name = str(ed.customer_name.dropna().iloc[0])
    rec_col = ed["reconciled"] if "reconciled" in ed.columns else pd.Series([False] * len(ed), index=ed.index)
    deposits = [{"date": (_s(r.received_at) or "")[:19].replace("T", " "),
                 "amount": _r2(r.amount_usd), "source": _s(r.get("source")),
                 "reconciled": bool(rec_col.get(idx, False))}
                for idx, r in ed.iterrows()][:300]

    L["ph"] = L.customer_phone.astype(str).str.replace(r"\D", "", regex=True)
    ld = L[L.ph == ph].copy()
    ld["cr"] = ld.credit_cents.fillna(0) / 100.0
    ld["db"] = ld.debit_cents.fillna(0) / 100.0
    ld["cat"] = ld.tx_type.map(_cat)
    handle = float(ld[ld.cat == "STAKE"].db.sum())
    returns = float(ld[ld.cat == "RETURN"].cr.sum())
    wdr = float(ld[ld.cat == "WITHDRAWAL"].db.sum())
    ggr = handle - returns
    bal = None
    if len(ld):
        cb = ld.sort_values("transaction_id", ascending=False).current_balance_cents.dropna()
        if len(cb):
            bal = round(float(cb.iloc[0]) / 100.0, 2)
    txns = [{"value_date": _s(r.value_date), "tx_type": _s(r.tx_type),
             "credit": _r2(r.cr), "debit": _r2(r.db),
             "balance": (None if pd.isna(r.current_balance_cents) else round(float(r.current_balance_cents) / 100.0, 2)),
             "reconciled": _s(r.reconciled)}
            for _, r in ld.sort_values("transaction_id", ascending=False).head(300).iterrows()]

    dep_usd = _r2(ed.amount_usd.sum())
    return {
        "phone": ph, "name": name,
        "summary": {
            "deposits_usd": dep_usd, "deposit_count": int(len(ed)),
            "handle_usd": round(handle, 2), "returns_usd": round(returns, 2),
            "ggr_usd": round(ggr, 2),
            "hold_pct": round(ggr / handle * 100, 1) if handle > 0 else None,
            "withdrawals_usd": round(wdr, 2),
            "current_balance_usd": bal,
            "net_cash_usd": round(dep_usd - wdr, 2),
            "reconciled_deposits": int(rec_col.sum()) if len(ed) else 0,
            "in_ledger": bool(len(ld)),
        },
        "deposits": deposits,
        "txns": txns,
    }


if __name__ == "__main__":
    m = compute(); materialize(m)
    k, c = m["kpis"], m["coverage"]
    print(f"deposits ${k['deposits_usd']:,.0f}/{k['deposit_count']:,}/{k['active_players']}p  "
          f"GGR ${k['ggr_usd']:,.0f} hold {k['hold_pct']}%  ledger {c['ledger_coverage_pct']}%")


def ingest_refunds(rows) -> dict:
    """Store ATH refund emails RAW (subject + body), keyed by message_id.

    Deliberately NOT parsed here. The refund parser lives in
    winin_worker.refund_guard, is unit-tested against a real captured email, and
    is the single source of truth for how a refund ties to its deposit. Parsing
    again in this process -- or in the JS fetcher -- would mean two regex
    implementations of one money rule, free to drift apart silently. Volume is
    ~24 per 90 days, so parsing at read time costs nothing.
    """
    import lancedb, pyarrow as pa
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    norm = []
    for r in rows or []:
        mid = r.get("message_id")
        if not mid:
            continue
        norm.append({
            "message_id": str(mid),
            "subject": _s(r.get("subject")) or "",
            "body": (_s(r.get("body")) or "")[:8000],
            "received_at": _s(r.get("received_at")) or "",
            "ingested_at": now,
        })
    db = lancedb.connect(LAKE)
    # DO NOT trust table_names() in this lakehouse. It is manifest-driven and
    # stale: it has been observed omitting tables that plainly exist (including
    # sportsbook_emails), which makes "create if not listed" race with reality and
    # fail as "table already exists". Ask by OPENING instead.
    def _open_or_none():
        try:
            return db.open_table("sportsbook_refunds")
        except Exception:
            return None
    tbl = _open_or_none()
    if not norm:
        return {"received": 0, "inserted": 0, "total": tbl.count_rows() if tbl else 0}
    if tbl is None:
        try:
            db.create_table("sportsbook_refunds", data=norm)
        except Exception:
            pass                      # lost a create race — fall through and upsert
        tbl = _open_or_none()
        if tbl is not None and tbl.count_rows() == len(norm):
            return {"received": len(norm), "inserted": len(norm), "total": len(norm)}
    if tbl is None:
        return {"received": len(norm), "inserted": 0, "error": "table unavailable"}
    before = tbl.count_rows()
    (tbl.merge_insert("message_id").when_not_matched_insert_all()
        .execute(pa.Table.from_pylist(norm).cast(tbl.schema)))
    after = tbl.count_rows()
    return {"received": len(norm), "inserted": after - before, "total": after}
