"""The email QUEUE — sportsbook_emails in the CAO lakehouse.

email_ledger = the queue; a row with reconciled == false is OUTSTANDING. This
store is the prod adapter the forward-reconcile runner injects as `email_store`:
  list_outstanding(...) -> queue rows        (task 1)
  is_reconciled(message_id) -> bool          (task 7 guard)
  mark_reconciled(message_id, ref)           (task 5 flip)

Scoped to RECENT by default (since_days) because the customer only cares about
draining CURRENT outstanding work, not the historical backlog.
"""
from __future__ import annotations

import os
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

LAKEHOUSE_CAO = os.environ.get("WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
EMAILS_TABLE = "sportsbook_emails"
_DEFAULT_SINCE_DAYS = int(os.environ.get("WININ_RECON_QUEUE_SINCE_DAYS", "3"))


def _san(s) -> str:
    return str(s).replace("'", "''")


class SportsbookEmailStore:
    def __init__(self, uri: str = LAKEHOUSE_CAO):
        import lancedb
        self._db = lancedb.connect(uri)
        self.uri = uri
        self._lock = threading.Lock()

    def _tbl(self):
        return self._db.open_table(EMAILS_TABLE)

    def list_outstanding(self, limit: Optional[int] = 200,
                         since_days: Optional[int] = _DEFAULT_SINCE_DAYS,
                         since_iso: Optional[str] = None) -> list[dict]:
        """Outstanding queue rows (parse_ok, reconciled == false), newest-first,
        scoped to the last `since_days` (or an explicit since_iso). Only the fields
        the runner needs."""
        if since_iso is None and since_days is not None:
            since_iso = (datetime.now(timezone.utc) - timedelta(days=since_days)) \
                .strftime("%Y-%m-%dT%H:%M:%SZ")
        where = "parse_ok = true AND reconciled = false"
        if since_iso:
            where += f" AND received_at >= '{_san(since_iso)}'"
        rows = self._tbl().search().where(where).limit(100000).to_list()
        rows.sort(key=lambda r: str(r.get("received_at") or ""), reverse=True)
        if limit:
            rows = rows[:limit]
        return [{"message_id": r.get("message_id"), "phone": r.get("phone"),
                 "amount_usd": r.get("amount_usd"), "received_at": r.get("received_at"),
                 "customer_name": r.get("customer_name")} for r in rows]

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
