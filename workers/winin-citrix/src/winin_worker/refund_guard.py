"""A refunded ATH payment must never be posted as a deposit.

The blind spot
==============
Every money gate in this pipeline asks *"has this deposit already been paid?"* —
the live duplicate scan, check_no_duplicate, the idempotency claim, the 1:1 credit
claim. Not one asks *"should this deposit still be paid at all?"*

So a customer sends $50 by ATH, the deposit email lands in our queue, ATH refunds
the payment, and our queue still shows $50 as payable. Armed, the pipeline would
credit the customer's wallet with money that was returned to them — and EVERY gate
would pass, because the customer is real, the amount is right, and there genuinely
is no matching credit in IWCS.

Measured 2026-07-27: 24 refunds in 90 days (~1 every 4 days), ingested by nothing.
Low volume, but it is the only error class that moves money in the wrong
direction, and no amount of duplicate-checking can see it.

Matching
========
The refund body carries everything needed, including the ORIGINAL transaction's
timestamp, so a refund keys to its deposit on exactly the fields the deposit
matcher already uses:

    Your refund related to the transaction #0060 received on Jul/20/2026, 07:38:48 PM
    Amount: $50.00
    Sent to: pedro velazquez - (787) 955-6328

  -> phone 7879556328, amount 5000 cents, original ATH clock 19:38

`received on ...` is the DEPOSIT's time, not the refund's — that is the join key.
The refund's own `Date:` line is when the money went back, which is useful for
audit but must never be used for matching.
"""

from __future__ import annotations

import logging
import os
import re
import threading
import time
from typing import Any, Optional

log = logging.getLogger(__name__)

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
REFUNDS_TABLE = "sportsbook_refunds"

# tolerance when tying a refund to its deposit, in minutes on a 12-hour clock
REFUND_TOL_MIN = int(os.environ.get("WININ_REFUND_TOL_MIN", "5"))

_RE_ORIGINAL = re.compile(
    r"related to the transaction\s*#?(\d+)\s*received on\s*([A-Za-z]{3}/\d{1,2}/\d{4},?\s*"
    r"\d{1,2}:\d{2}:\d{2}\s*[APM]{2})", re.I)
_RE_AMOUNT = re.compile(r"Amount:?\s*\$\s*([\d,]+\.\d{2})", re.I)
_RE_SENT_TO = re.compile(r"Sent to:?\s*(.+?)\s*-\s*\(?(\d{3})\)?\s*(\d{3})-?(\d{4})", re.I)
_RE_SUBJ_AMT = re.compile(r"refunded\s*\$\s*([\d,]+\.\d{2})", re.I)


def _cents(s: Optional[str]) -> Optional[int]:
    if not s:
        return None
    try:
        return int(round(float(str(s).replace(",", "")) * 100))
    except (TypeError, ValueError):
        return None


def parse_refund(subject: str, body: str) -> dict:
    """Extract {ok, amount_cents, phone, original_ath, original_txn, reason}.

    Fails CLOSED on a partial read: without BOTH a phone and an amount the refund
    cannot be tied to a deposit, and a refund we cannot place is worse than
    useless — it would either void nothing or void the wrong thing.
    """
    body = (body or "").replace(" ", " ")
    out: dict[str, Any] = {"ok": False, "amount_cents": None, "phone": None,
                           "original_ath": None, "original_txn": None, "reason": None}

    m = _RE_SENT_TO.search(body)
    if m:
        out["phone"] = f"{m.group(2)}{m.group(3)}{m.group(4)}"

    amt = _RE_AMOUNT.search(body)
    out["amount_cents"] = _cents(amt.group(1)) if amt else None
    if out["amount_cents"] is None:                    # fall back to the subject
        sa = _RE_SUBJ_AMT.search(subject or "")
        out["amount_cents"] = _cents(sa.group(1)) if sa else None

    orig = _RE_ORIGINAL.search(body)
    if orig:
        out["original_txn"] = orig.group(1)
        out["original_ath"] = re.sub(r"\s+", " ", orig.group(2)).strip()

    if not out["phone"]:
        out["reason"] = "no phone in refund body — cannot tie to a deposit"
    elif out["amount_cents"] is None:
        out["reason"] = "no amount in refund"
    else:
        out["ok"] = True
    return out


def refund_clock(original_ath: Optional[str]) -> Optional[int]:
    """The ORIGINAL deposit's time as a 12-hour clock position (0..719).

    Reuses the same folding the deposit matcher uses, so a refund and its deposit
    are compared on identical terms.
    """
    if not original_ath:
        return None
    from .iwcs_ledger_store import parse_clock_positions
    pos = parse_clock_positions(original_ath)
    return min(pos) if pos else None


class RefundStore:
    """Refunds, keyed by message_id. Additive; nothing is ever deleted."""

    def __init__(self, uri: str = LAKEHOUSE_CAO):
        self._uri, self._lock, self._db = uri, threading.Lock(), None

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
            return db.open_table(REFUNDS_TABLE)
        except Exception:
            return None

    def record(self, *, message_id: str, subject: str = "", body: str = "",
               received_at: Optional[str] = None, **_legacy) -> int:
        """Store a refund RAW. Parsing happens at read time via parse_refund, so
        there is exactly one implementation of how a refund ties to a deposit."""
        rec = [{
            "message_id": str(message_id), "subject": str(subject or ""),
            "body": str(body or "")[:8000],
            "received_at": str(received_at or ""),
            "ingested_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }]
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    self._conn().create_table(REFUNDS_TABLE, data=rec)
                else:
                    (tbl.merge_insert("message_id").when_matched_update_all()
                        .when_not_matched_insert_all().execute(rec))
            return 1
        except Exception as err:
            log.warning("refund_store.record failed for %s: %s", message_id, err)
            return 0

    def for_phone(self, phone: str, limit: int = 5000) -> list[dict]:
        """Refunds for this customer, parsed on read.

        A full scan + parse is fine at this volume (~24 per 90 days) and keeps the
        stored rows raw, so a parser fix applies retroactively to every refund we
        ever received instead of only to ones ingested after the fix.
        """
        digits = re.sub(r"\D", "", str(phone or ""))
        if not digits:
            return []
        try:
            tbl = self._table()
            if tbl is None:
                return []
            rows = tbl.search().limit(limit).to_list()
        except Exception as err:
            log.warning("refund_store.for_phone failed for %s: %s", digits, err)
            return []
        out = []
        for r in rows:
            p = parse_refund(r.get("subject") or "", r.get("body") or "")
            if not p.get("ok") or p.get("phone") != digits:
                continue
            out.append({**p, "message_id": r.get("message_id"),
                        "received_at": r.get("received_at")})
        return out


_STORE: Optional[RefundStore] = None


def get_refund_store() -> RefundStore:
    global _STORE
    if _STORE is None:
        _STORE = RefundStore()
    return _STORE


def find_refund(phone: str, amount_cents: int, ath_clock: Optional[int],
                store=None) -> Optional[dict]:
    """The refund that voids this deposit, or None.

    Same discipline as the credit matcher: exact amount, and the ORIGINAL ATH time
    within tolerance. A refund whose original time is unreadable is matched on
    amount alone — deliberately WIDER than the credit matcher, because the cost of
    a false positive is a deposit held for a human, while the cost of a false
    negative is crediting money that was already returned.
    """
    st = store or get_refund_store()
    for r in st.for_phone(phone):
        if int(r.get("amount_cents") or 0) != int(amount_cents or -1):
            continue
        rc = refund_clock(r.get("original_ath"))
        if rc is None or ath_clock is None:
            return r                       # amount-only: hold, do not post
        from .iwcs_ledger_store import clock_distance
        if clock_distance(rc, ath_clock) <= REFUND_TOL_MIN:
            return r
    return None
