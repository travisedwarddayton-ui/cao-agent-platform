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
import re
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

# ── ATH-time proximity (WININ-001 cross-actor duplicate discrimination) ──────
#
# The ATH-Móvil payment time is the one identifier intrinsic to a deposit that
# survives across whoever posts it: the bot writes it into the IWCS Reason/note
# ("ATH Movil 7/22/2026 9:25 AM Devo") and an employee posting the SAME deposit
# notes the same time from the same ATH notification ("Jul/09/2026, 11:49:59 AM",
# "ath movil 7/11/26 11:19am"). So a same-amount candidate whose note carries a
# CONFIDENTLY DIFFERENT time is a different deposit — not our duplicate. This
# turns the loose (phone+amount+window) gate into a per-deposit discriminator.
_TIME_RE = re.compile(r"(\d{1,2}):(\d{2})(?::\d{2})?")


def parse_clock_positions(text: str) -> set[int]:
    """Extract every H:MM time token from a free-text note and return each as a
    position on a 12-HOUR clock (0..719 minutes).

    Folding to a 12-hour clock is deliberate: AM/PM is the least reliable part of
    these hand-typed, OCR'd notes and is often absent ("7/20/26 4:38"), whereas
    the H:MM is what both actors copy from the same ATH notification. Seconds are
    dropped. Date/reference numbers have no colon and don't match; junk tokens
    (hour>23 / min>59) are ignored."""
    out: set[int] = set()
    for h, m in _TIME_RE.findall(text or ""):
        hi, mi = int(h), int(m)
        if hi > 23 or mi > 59:
            continue
        out.add((hi % 12) * 60 + mi)
    return out


def clock_distance(a: int, b: int) -> int:
    """Circular distance in minutes on a 12-hour (720-minute) clock."""
    d = abs(a - b) % 720
    return min(d, 720 - d)


def filter_by_time_proximity(rows: list[dict], ath_clock: Optional[int],
                             tolerance_min: int) -> list[dict]:
    """Drop same-amount candidates whose note time is CONFIDENTLY different from
    this deposit's ATH time. Conservative by construction: a candidate with no
    readable time is KEPT (still a possible duplicate) — a candidate is dropped
    ONLY when it has a parseable time and none of its parsed positions land within
    ``tolerance_min`` of ``ath_clock``. ``ath_clock=None`` → no filtering."""
    if ath_clock is None:
        return rows
    kept: list[dict] = []
    for r in rows:
        note_times = parse_clock_positions(str(r.get("description") or ""))
        if not note_times or any(clock_distance(t, ath_clock) <= tolerance_min
                                 for t in note_times):
            kept.append(r)
    return kept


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
    # RPA reconciliation-queue state (separate from the arithmetic `reconciled`
    # verdict above): false → in_progress → finished. New scraped rows default to
    # 'false' (outstanding); the RPA flips them as it drains the outstanding queue.
    is_reconciled:    str = "false"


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
        # See refund_guard: table_names() is manifest-driven here and can omit a
        # table that exists. Open and let the failure tell us.
        try:
            return self._db.open_table(name)
        except Exception:
            return None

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
                    existing[e["row_key"]] = (e.get("first_seen", now),
                                              e.get("is_reconciled", "false"))
            except Exception:
                pass
            # A re-scrape re-reads the whole ledger, so preserve first_seen AND the
            # RPA reconciliation state — a re-scrape must NEVER reset a row that is
            # already in_progress/finished back to 'false'.
            for rec in records:
                if rec["row_key"] in existing:
                    rec["first_seen"], rec["is_reconciled"] = existing[rec["row_key"]]
            (tbl.merge_insert("row_key")
                .when_matched_update_all()
                .when_not_matched_insert_all()
                .execute(records))
        return len(records)

    _RECON_STATES = ("false", "in_progress", "finished")

    def set_reconciled(self, row_keys: list[str], state: str) -> int:
        """Set the RPA reconciliation-queue state (false|in_progress|finished) on
        the given iwcs_ledger rows. This is how the RPA drains the outstanding
        queue: mark 'in_progress' when it picks a row up, 'finished' once the
        deposit is reconciled against the email queue. Idempotent; unknown state
        or empty keys is a no-op."""
        if not row_keys or state not in self._RECON_STATES:
            return 0
        with self._lock:
            tbl = self._table(LEDGER_TABLE)
            if tbl is None:
                return 0
            in_list = ",".join(f"'{_san(k)}'" for k in row_keys)
            tbl.update(where=f"row_key IN ({in_list})",
                       values={"is_reconciled": state})
        return len(row_keys)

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

    def _candidate_deposit_rows(self, *, phone: str, amount_cents: int,
                                since_days: int, not_before: Optional[str],
                                ath_clock: Optional[int],
                                time_tolerance_min: Optional[int],
                                clean: bool) -> list[dict]:
        """Shared body for the same-customer / same-amount / in-window candidate
        query. ``clean=True`` returns arithmetic-verified rows (the confirmed
        duplicate signal — find_matching_deposit); ``clean=False`` returns the
        NON-clean rows (quarantined_math / unverifiable) that a data-quality
        filter drops but the money gate must still surface (find_uncertain_deposit,
        WININ-001 G2). Both apply the ``not_before`` date floor and the ATH-time
        proximity filter identically."""
        tbl = self._table(LEDGER_TABLE)
        if tbl is None:
            return []
        cutoff = time.time() - since_days * 86400
        recon_pred = (f"reconciled = '{RECON_CLEAN}'" if clean
                      else f"reconciled != '{RECON_CLEAN}'")
        rows = (tbl.search()
                .where(f"customer_phone = '{_san(phone)}' "
                       f"AND credit_cents = {int(amount_cents)} "
                       f"AND {recon_pred} "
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

        # ATH-time proximity: among same-amount in-window candidates, drop any
        # whose note carries a confidently-different time (a different deposit).
        # Conservative — see filter_by_time_proximity. No-op when ath_clock=None.
        tol = int(time_tolerance_min if time_tolerance_min is not None
                  else os.environ.get("WININ_DUP_TIME_TOLERANCE_MIN", "15"))
        return filter_by_time_proximity(rows, ath_clock, tol)

    def find_matching_deposit(self, *, phone: str, amount_cents: int,
                              since_days: int = 3,
                              not_before: Optional[str] = None,
                              ath_clock: Optional[int] = None,
                              time_tolerance_min: Optional[int] = None) -> list[dict]:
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
        return self._candidate_deposit_rows(
            phone=phone, amount_cents=amount_cents, since_days=since_days,
            not_before=not_before, ath_clock=ath_clock,
            time_tolerance_min=time_tolerance_min, clean=True)

    def find_uncertain_deposit(self, *, phone: str, amount_cents: int,
                               since_days: int = 3,
                               not_before: Optional[str] = None,
                               ath_clock: Optional[int] = None,
                               time_tolerance_min: Optional[int] = None) -> list[dict]:
        """Same-customer / same-amount / in-window credits that are NOT arithmetic
        -clean (quarantined_math / unverifiable). find_matching_deposit ignores
        these as a data-quality measure, but for the pre-post MONEY gate a same-
        amount credit we could not verify is exactly the case to STOP on — a
        duplicate that scraped under shaky OCR must not slip through as 'no match'.
        check_no_duplicate treats a hit here as needs_review (fail closed), not a
        confirmed duplicate. WININ-001 G2."""
        return self._candidate_deposit_rows(
            phone=phone, amount_cents=amount_cents, since_days=since_days,
            not_before=not_before, ath_clock=ath_clock,
            time_tolerance_min=time_tolerance_min, clean=False)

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
