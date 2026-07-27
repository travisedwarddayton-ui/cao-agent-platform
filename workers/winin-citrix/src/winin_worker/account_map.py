"""phone -> IWCS account number, learned by observing the customer's own page.

Why this is needed
==================
The wrong-customer check in page_state.ensure_page takes an `expected_account`
and refuses when the on-screen banner disagrees. Nothing could supply that value,
so the check has never been able to fire — it has been audit-only since it was
written.

The obstacle was that we had no account numbers at all. `iwcs_ledger.
customer_account` looks like one but is just the phone repeated: the reader calls
`scrape.invoke({"phone": phone, "account": phone, ...})`. So every row is filed
under a key we chose, never under the identity IWCS itself displays — which is
exactly the mislabelling risk the check exists to prevent.

page_state.observe_page already reads the real number off the banner (y~180,
e.g. 217718322). This records it, so the assertion finally has something to
assert against.

Learned, not configured: the map fills in as customers are scraped. An unknown
phone yields None and the caller degrades to today's behaviour rather than
blocking — a customer we have never seen must not be un-processable.
"""

from __future__ import annotations

import logging
import os
import re
import threading
import time
from typing import Optional

log = logging.getLogger(__name__)

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
TABLE = "winin_customer_accounts"


class AccountMap:
    def __init__(self, uri: str = LAKEHOUSE_CAO):
        self._uri, self._lock, self._db = uri, threading.Lock(), None

    def _conn(self):
        if self._db is None:
            import lancedb
            self._db = lancedb.connect(self._uri)
        return self._db

    def _table(self):
        # Never gate on table_names() — see refund_guard: it is manifest-driven
        # here and omits tables that exist.
        try:
            return self._conn().open_table(TABLE)
        except Exception:
            return None

    def learn(self, phone: str, account: str) -> int:
        """Record what IWCS showed for this customer. Idempotent on phone."""
        digits = re.sub(r"\D", "", str(phone or ""))
        acct = re.sub(r"\D", "", str(account or ""))
        if not digits or not acct:
            return 0
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        rec = [{"phone": digits, "account": acct, "first_seen": now, "last_seen": now}]
        try:
            with self._lock:
                tbl = self._table()
                if tbl is None:
                    self._conn().create_table(TABLE, data=rec)
                    return 1
                prior = tbl.search().where(f"phone = '{digits}'").limit(1).to_list()
                if prior and str(prior[0].get("account")) != acct:
                    # Two different IWCS accounts for one phone. Do not overwrite
                    # silently: that is either a real duplicate customer or a
                    # mis-navigation, and both need a human, not a last-write-wins.
                    log.warning("account_map: CONFLICT for %s — stored %s, observed %s",
                                digits, prior[0].get("account"), acct)
                    return 0
                (tbl.merge_insert("phone").when_matched_update_all()
                    .when_not_matched_insert_all().execute(rec))
            return 1
        except Exception as err:
            log.warning("account_map.learn failed for %s: %s", digits, err)
            return 0

    def account_for(self, phone: str) -> Optional[str]:
        digits = re.sub(r"\D", "", str(phone or ""))
        if not digits:
            return None
        try:
            tbl = self._table()
            if tbl is None:
                return None
            rows = tbl.search().where(f"phone = '{digits}'").limit(1).to_list()
            return str(rows[0]["account"]) if rows else None
        except Exception as err:
            log.warning("account_map.account_for failed for %s: %s", digits, err)
            return None


_MAP: Optional[AccountMap] = None


def get_account_map() -> AccountMap:
    global _MAP
    if _MAP is None:
        _MAP = AccountMap()
    return _MAP
