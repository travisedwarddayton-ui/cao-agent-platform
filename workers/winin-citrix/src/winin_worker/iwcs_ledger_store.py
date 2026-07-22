"""Local mirror of the IWCS per-customer Balance-history ledger.

Stored in the Deathstar-Lakehouse **CAO** database (LanceDB), table
``iwcs_ledger`` — one row per IWCS transaction, keyed by
``account:transaction_id``. A companion ``iwcs_ledger_scrapes`` table records
each scrape run (rows seen / clean / quarantined / when).

Why it exists
=============
IWCS is the authoritative transaction ledger, but it lives inside the Citrix HDX
session: no HTTP reach to the app host (times out — HDX-only), no DOM, no CSV
export, and Citrix does not mirror its clipboard. The only way to get the ledger
out is to drive the RPA and read the rendered Balance-history table. This store
holds the result so the app can show the full ledger and which rows reconciled.

Trust model for read money
==========================
A figure read from the screen cannot be trusted alone. The Balance-history table
carries a running balance, so each row is checked against the previous
(current == prev + credit - debit). ``reconciled='clean'`` = arithmetic checks
out; ``'quarantined_math'`` = it did not and the row is NEVER treated as truth.
The double-post gate only trusts clean rows.

Idempotent upsert by (customer_account, transaction_id) via LanceDB
``merge_insert``. Nothing is deleted (lakehouse NO-DROP rule); a re-scrape only
refreshes/adds rows and advances ``last_seen``.
"""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, asdict
from typing import Any, Optional

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
LEDGER_TABLE = "iwcs_ledger"
SCRAPES_TABLE = "iwcs_ledger_scrapes"

RECON_CLEAN = "clean"
RECON_QUARANTINE_MATH = "quarantined_math"
RECON_UNVERIFIABLE = "unverifiable"


@dataclass
class LedgerRow:
    customer_account: str
    customer_phone:   Optional[str]
    transaction_id:   int
    value_date:       Optional[str]
    tx_type:          Optional[str]
    reference:        Optional[str]
    ext_reference:    Optional[str]
    description:      Optional[str]
    created_by_user:  Optional[str]
    ccy:              Optional[str]
    debit_cents:      int
    credit_cents:     int
    current_balance_cents: Optional[int]
    trading_balance_cents: Optional[int]
    reconciled:       str
    is_ours:          int
    scraped_at:       float


def _row_key(account: str, tid: int) -> str:
    return f"{account}:{tid}"


def _record(r: LedgerRow, now: float) -> dict:
    d = asdict(r)
    d["row_key"] = _row_key(r.customer_account, r.transaction_id)
    d["first_seen"] = now
    d["last_seen"] = now
    return d


class IwcsLedgerStore:
    """LanceDB-backed store in the lakehouse CAO db. File-based, no server."""

    def __init__(self, uri: str = LAKEHOUSE_CAO):
        import lancedb
        self._lock = threading.Lock()
        self._db = lancedb.connect(uri)
        self.uri = uri

    def _table(self, name: str):
        return self._db.open_table(name) if name in self._db.table_names() else None

    def upsert_rows(self, rows: list[LedgerRow]) -> int:
        if not rows:
            return 0
        now = time.time()
        records = [_record(r, now) for r in rows]
        with self._lock:
            tbl = self._table(LEDGER_TABLE)
            if tbl is None:
                self._db.create_table(LEDGER_TABLE, data=records)
                return len(records)
            # Preserve first_seen on rows we've seen before (the scrape re-reads
            # the whole ledger every run; first_seen must not reset each time).
            keys = [rec["row_key"] for rec in records]
            existing = {}
            try:
                in_list = ",".join(f"'{_san(k)}'" for k in keys)
                for e in tbl.search().where(f"row_key IN ({in_list})").limit(len(keys)).to_list():
                    existing[e["row_key"]] = e.get("first_seen", now)
            except Exception:
                pass
            for rec in records:
                if rec["row_key"] in existing:
                    rec["first_seen"] = existing[rec["row_key"]]
            (tbl.merge_insert("row_key")
                .when_matched_update_all()
                .when_not_matched_insert_all()
                .execute(records))
        return len(records)

    def record_scrape(self, *, customer_account, customer_phone, at, rows_seen,
                      rows_clean, rows_quarantined, pages, ok, note="") -> None:
        rec = [{
            "customer_account": customer_account, "customer_phone": customer_phone,
            "at": float(at), "rows_seen": int(rows_seen), "rows_clean": int(rows_clean),
            "rows_quarantined": int(rows_quarantined), "pages": int(pages),
            "ok": 1 if ok else 0, "note": note or "",
        }]
        with self._lock:
            tbl = self._table(SCRAPES_TABLE)
            if tbl is None:
                self._db.create_table(SCRAPES_TABLE, data=rec)
            else:
                tbl.add(rec)

    def ledger_for(self, *, phone: Optional[str] = None,
                   account: Optional[str] = None, limit: int = 500) -> list[dict]:
        tbl = self._table(LEDGER_TABLE)
        if tbl is None:
            return []
        q = tbl.search()
        if account:
            q = q.where(f"customer_account = '{_san(account)}'")
        elif phone:
            q = q.where(f"customer_phone = '{_san(phone)}'")
        rows = q.limit(limit).to_list()
        rows.sort(key=lambda r: r.get("transaction_id", 0), reverse=True)
        return rows

    def find_by_ext_reference(self, ext_reference: str) -> list[dict]:
        """Deterministic double-post check — only CLEAN rows are authoritative."""
        tbl = self._table(LEDGER_TABLE)
        if tbl is None:
            return []
        return (tbl.search()
                .where(f"ext_reference = '{_san(ext_reference)}' "
                       f"AND reconciled = '{RECON_CLEAN}'")
                .limit(50).to_list())

    def find_matching_deposit(self, *, phone: str, amount_cents: int,
                              since_days: int = 3,
                              not_before: Optional[str] = None) -> list[dict]:
        """Mirror-based double-post detection for a deposit we're about to post.

        The live IWCS Balance-history FILTER fields do NOT match the displayed
        columns (verified 2026-07-22: filtering by a known Transaction ID / the
        shown Ext.reference returns 'no records'), so the gate queries our own
        mirror instead — kept fresh by the 5-min cron + a pre-post sync. A
        matching CREDIT (credit_cents == amount) to this customer within the
        recent window is a candidate duplicate. Only CLEAN rows count.

        ``not_before`` (an "MM/DD/YYYY" date, typically the deposit's own date):
        a credit whose IWCS value_date PREDATES the deposit cannot be that
        deposit's credit (it hadn't happened yet), so it is NOT a duplicate.
        This stops a repeat customer's earlier same-amount deposit from
        false-blocking a genuinely-owed later one (proven 2026-07-22: Manuel's
        07/22 $20 vs a separate 07/20 $20 credit). Unparseable dates are kept
        (conservative — still a candidate)."""
        tbl = self._table(LEDGER_TABLE)
        if tbl is None:
            return []
        cutoff = time.time() - since_days * 86400
        rows = (tbl.search()
                .where(f"customer_phone = '{_san(phone)}' "
                       f"AND credit_cents = {int(amount_cents)} "
                       f"AND reconciled = '{RECON_CLEAN}' "
                       f"AND scraped_at >= {cutoff}")
                .limit(50).to_list())
        if not_before:
            from datetime import datetime
            try:
                floor = datetime.strptime(not_before[:10], "%m/%d/%Y").date()
            except ValueError:
                floor = None
            if floor is not None:
                kept = []
                for r in rows:
                    vd = str(r.get("value_date") or "").strip()[:10]
                    try:
                        d = datetime.strptime(vd, "%m/%d/%Y").date()
                    except ValueError:
                        kept.append(r)      # unparseable → conservative, keep
                        continue
                    if d >= floor:
                        kept.append(r)      # credited on/after the deposit → real candidate
                rows = kept
        return rows

    def summary(self) -> dict:
        tbl = self._table(LEDGER_TABLE)
        if tbl is None:
            return {"n": 0, "clean": 0, "quarantined": 0, "ours": 0,
                    "customers": 0, "last_scrape_at": None}
        rows = tbl.search().limit(100_000).to_list()
        d = {
            "n": len(rows),
            "clean": sum(1 for r in rows if r.get("reconciled") == RECON_CLEAN),
            "quarantined": sum(1 for r in rows if r.get("reconciled") == RECON_QUARANTINE_MATH),
            "ours": sum(int(r.get("is_ours") or 0) for r in rows),
            "customers": len({r.get("customer_account") for r in rows}),
        }
        stbl = self._table(SCRAPES_TABLE)
        last = None
        if stbl is not None:
            srows = stbl.search().limit(100_000).to_list()
            if srows:
                last = max(r.get("at", 0) for r in srows)
        d["last_scrape_at"] = last

        # posted_today = sum of deposit credits whose IWCS value_date is TODAY
        # in Eastern time. Deposits are 'top-up' / 'Account top-up' / 'Dp'; the
        # amount is credit_cents; value_date renders as "MM/DD/YYYY <label>".
        try:
            from datetime import datetime
            from zoneinfo import ZoneInfo
            today_et = datetime.now(ZoneInfo("America/New_York")).strftime("%m/%d/%Y")
        except Exception:
            today_et = None
        pt_cents = 0
        pt_count = 0
        pt_quarantined = 0
        if today_et:
            for r in rows:
                tt = str(r.get("tx_type") or "").strip().lower()
                if not (("top-up" in tt) or tt in ("dp", "deposit")):
                    continue
                if not str(r.get("value_date") or "").strip().startswith(today_et):
                    continue
                # Trust model: only CLEAN rows carry a validated amount. A
                # quarantined row is counted but never summed (its credit read
                # is not trustworthy) — surfaced separately so the UI can flag it.
                if r.get("reconciled") == RECON_CLEAN:
                    pt_cents += int(r.get("credit_cents") or 0)
                    pt_count += 1
                else:
                    pt_quarantined += 1
        d["posted_today_cents"] = pt_cents
        d["posted_today_count"] = pt_count
        d["posted_today_quarantined"] = pt_quarantined
        d["posted_today_et_date"] = today_et
        return d


def _san(s: str) -> str:
    return str(s).replace("'", "''")


_SINGLETON: Optional[IwcsLedgerStore] = None
_LOCK = threading.Lock()


def get_store() -> IwcsLedgerStore:
    global _SINGLETON
    if _SINGLETON is None:
        with _LOCK:
            if _SINGLETON is None:
                _SINGLETON = IwcsLedgerStore()
    return _SINGLETON
