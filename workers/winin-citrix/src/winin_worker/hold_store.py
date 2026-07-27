"""Durable record of every deposit the pipeline REFUSED, and why.

Why this exists
===============
A hold was invisible. `hold_for_review` set an in-memory outcome and nothing else,
so the refusal died with the run: two consecutive cron ticks reported
`needs_review: 2` then `outstanding: 2` for the same deposits, and the Finance tab
rendered both identically as "outstanding" because `finance_today()` derives status
from a single boolean (`"done" if reconciled else "outstanding"`).

The operator therefore could not distinguish:
  * routine  — deposit simply not posted yet, nothing to do;
  * a REFUSAL — the bot found something wrong and stopped, a human must look.

Carlos asked for exactly this on the 2026-07-22 call: *"These were just rejected.
Why were they rejected? Where can I see that?"* This table is that answer.

Design
======
Separate table rather than a column on `sportsbook_emails`: the lakehouse rule is
additive-only, and a hold is a *run observation* with its own lifecycle, not an
attribute of the email. Keyed by `message_id` so the newest hold for a deposit
replaces the older one (merge_insert) — you want the current reason, not a pile.

`clear()` is called when a deposit later reconciles or posts, so a stale refusal
can never keep showing after the deposit is settled. Clearing writes
`cleared_at`; nothing is ever deleted (lakehouse NO-DROP rule).
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Any, Optional

log = logging.getLogger(__name__)

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
HOLDS_TABLE = "winin_deposit_holds"


def _san(v: Any) -> str:
    return str(v or "").replace("'", "''")


class HoldStore:
    """Append/upsert store for deposit holds. Never raises into the money path."""

    def __init__(self, uri: str = LAKEHOUSE_CAO):
        self._uri = uri
        self._lock = threading.Lock()
        self._db = None

    def _conn(self):
        if self._db is None:
            import lancedb
            self._db = lancedb.connect(self._uri)
        return self._db

    def _table(self):
        db = self._conn()
        # DO NOT gate on table_names(): it is manifest-driven in this lakehouse and
        # has been observed OMITTING tables that plainly exist. Gating on it makes a
        # store silently report "no table" and return nothing -- which for the refund
        # guard means it protects nothing while every test still passes. Ask by
        # OPENING.
        try:
            return db.open_table(HOLDS_TABLE)
        except Exception:
            return None

    def record(self, *, message_id: str, phone: Optional[str], amount_cents: int,
               reason: str, run_id: Optional[str] = None,
               outcome: str = "needs_review") -> int:
        """Upsert the CURRENT hold for a deposit. Idempotent on message_id."""
        if not message_id:
            return 0
        rec = [{
            "message_id": str(message_id),
            "phone": str(phone or ""),
            "amount_cents": int(amount_cents or 0),
            "reason": (reason or "unspecified")[:500],
            "outcome": outcome,
            "run_id": str(run_id or ""),
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "cleared_at": "",
        }]
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    self._conn().create_table(HOLDS_TABLE, data=rec)
                else:
                    (tbl.merge_insert("message_id")
                        .when_matched_update_all()
                        .when_not_matched_insert_all()
                        .execute(rec))
            return 1
        except Exception as err:          # a hold record must never break a run
            log.warning("hold_store.record failed for %s: %s", message_id, err)
            return 0

    def clear(self, message_id: str) -> int:
        """Mark a hold resolved — the deposit reconciled or posted. Never deletes."""
        if not message_id:
            return 0
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    return 0
                tbl.update(where=f"message_id = '{_san(message_id)}'",
                           values={"cleared_at": time.strftime(
                               "%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            return 1
        except Exception as err:
            log.warning("hold_store.clear failed for %s: %s", message_id, err)
            return 0

    def active(self, limit: int = 5000) -> list[dict]:
        """Holds that have not been cleared — what the operator must look at."""
        try:
            tbl = self._table()
            if tbl is None:
                return []
            rows = tbl.search().where("cleared_at = ''").limit(limit).to_list()
            return sorted(rows, key=lambda r: str(r.get("at") or ""), reverse=True)
        except Exception as err:
            log.warning("hold_store.active failed: %s", err)
            return []


_STORE: Optional[HoldStore] = None


def get_hold_store() -> HoldStore:
    global _STORE
    if _STORE is None:
        _STORE = HoldStore()
    return _STORE
