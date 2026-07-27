"""The email QUEUE — sportsbook_emails in the CAO lakehouse.

email_ledger = the queue; a row with reconciled == false is OUTSTANDING. This
store is the prod adapter the forward-reconcile runner injects as `email_store`:
  list_outstanding(...) -> queue rows        (task 1)
  is_reconciled(message_id) -> bool          (task 7 guard)
  mark_reconciled(message_id, ref)           (task 5 flip)

DEFAULT SCOPE = the current PR (sysdate) date — the SAME window the Finance
ledger shows — because the customer only cares about draining TODAY's outstanding
work, not the historical backlog. Pass since_iso/until_iso to override.
"""
from __future__ import annotations

import os
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from zoneinfo import ZoneInfo

LAKEHOUSE_CAO = os.environ.get("WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
EMAILS_TABLE = "sportsbook_emails"


def _san(s) -> str:
    return str(s).replace("'", "''")


def _pr_today_utc_window() -> tuple[str, str]:
    """[start, end) as UTC-ISO for the CURRENT Puerto-Rico (sysdate) date. This is
    the DEFAULT scope for both the Finance ledger and the reconcile queue —
    received_at is stored UTC, so today-in-PR is a UTC half-open window."""
    pr = ZoneInfo("America/Puerto_Rico")
    d = datetime.now(pr).date()
    start = datetime(d.year, d.month, d.day, tzinfo=pr).astimezone(timezone.utc)
    end = start + timedelta(days=1)
    return (start.strftime("%Y-%m-%dT%H:%M:%SZ"), end.strftime("%Y-%m-%dT%H:%M:%SZ"))


class SportsbookEmailStore:
    def __init__(self, uri: str = LAKEHOUSE_CAO):
        import lancedb
        self._db = lancedb.connect(uri)
        self.uri = uri
        self._lock = threading.Lock()

    def _tbl(self):
        return self._db.open_table(EMAILS_TABLE)

    def list_for_phone(self, phone, since_iso=None, until_iso=None, limit: int = 500):
        """Every deposit email for ONE customer in a time window, reconciled or not.

        Used by the post-commit over-credit check, which must compare what the
        customer REQUESTED that day against what IWCS credited them across all
        actors. Reconciled ones count: a deposit already posted is still part of
        the day's expected total, and excluding them would make the expected side
        too small and every second deposit look like an over-credit.
        """
        import re as _re
        digits = _re.sub(r"\D", "", str(phone or ""))
        if not digits:
            return []
        where = [f"phone = '{_san(digits)}'", "parse_ok = true"]
        if since_iso:
            where.append(f"received_at >= '{_san(since_iso)}'")
        if until_iso:
            where.append(f"received_at < '{_san(until_iso)}'")
        try:
            return self._tbl().search().where(" AND ".join(where)).limit(limit).to_list()
        except Exception as err:
            log.warning("email_store.list_for_phone failed for %s: %s", digits, err)
            return []

    def list_outstanding(self, limit: Optional[int] = None,
                         since_iso: Optional[str] = None,
                         until_iso: Optional[str] = None) -> list[dict]:
        """Outstanding queue rows (parse_ok, reconciled == false), OLDEST-first (FIFO).
        A deposit queue must serve the longest-waiting request first, so the drain
        processes in arrival order (the customer who requested at 14:27 goes before
        one at 20:36). DEFAULT SCOPE = the current PR (sysdate) date. Pass
        since_iso/until_iso only to override (e.g. a backfill)."""
        if since_iso is None and until_iso is None:
            since_iso, until_iso = _pr_today_utc_window()
        where = "parse_ok = true AND reconciled = false"
        if since_iso:
            where += f" AND received_at >= '{_san(since_iso)}'"
        if until_iso:
            where += f" AND received_at < '{_san(until_iso)}'"
        rows = self._tbl().search().where(where).limit(100000).to_list()
        rows.sort(key=lambda r: str(r.get("received_at") or ""))   # FIFO: oldest first
        if limit:
            rows = rows[:limit]
        return [{"message_id": r.get("message_id"), "phone": r.get("phone"),
                 "amount_usd": r.get("amount_usd"), "received_at": r.get("received_at"),
                 "customer_name": r.get("customer_name")} for r in rows]

    def claimed_refs(self, since_iso: Optional[str] = None,
                     until_iso: Optional[str] = None) -> set:
        """The set of iwcs_ledger credit references already LINKED by a reconciled
        email (reconciled == true, reconciled_ref set) — the 1:1 CLAIM ledger. A
        credit whose reference is in this set has been consumed by one request and
        must not be matched to another (else two requests both mark 'done' off one
        credit). This is the durable side of single-link 'done'."""
        rows = (self._tbl().search()
                .where("reconciled = true")
                .limit(100000).to_list())
        return {str(r.get("reconciled_ref")) for r in rows
                if r.get("reconciled_ref") not in (None, "")}

    def is_reconciled(self, message_id: Optional[str]) -> bool:
        if not message_id:
            return False
        r = self._tbl().search().where(f"message_id = '{_san(message_id)}'").limit(1).to_list()
        return bool(r and r[0].get("reconciled"))

    def mark_reconciled(self, message_id: Optional[str], ref) -> int:
        """Drain a queue item: reconciled=true + ref + timestamp. Idempotent."""
        if not message_id:
            return 0
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with self._lock:
            self._tbl().update(
                where=f"message_id = '{_san(message_id)}'",
                values={"reconciled": True, "reconciled_ref": str(ref), "reconciled_at": now})
        return 1
