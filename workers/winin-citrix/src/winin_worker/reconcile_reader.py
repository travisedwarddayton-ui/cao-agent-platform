"""Prod IWCS reader for the forward-reconcile runner (the injected `reader`).

read_deposits(phone) runs the AS-BUILT TARGETED search + ledger scrape on the warm
:99 session — which upserts that customer's rows into iwcs_ledger (is_reconciled
defaults 'false') — then returns their still-outstanding DEPOSIT rows as match
candidates {row_key, transaction_id, credit_cents, description}.

LIVE-only in prod (needs the Citrix session). The search/scrape graphs, the page,
and the candidate source are all injectable, so the READER'S ORCHESTRATION
(search -> scrape -> candidates; not-found short-circuit) unit-tests offline.
"""
from __future__ import annotations

import logging
import os
import re
from typing import Any, Callable, Optional

log = logging.getLogger(__name__)

LAKEHOUSE_CAO = os.environ.get("WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
_LEDGER_TABLE = "iwcs_ledger"


def _is_deposit(tx_type: Optional[str]) -> bool:
    t = (tx_type or "").lower()
    if t.startswith("stake"):
        return False
    return bool(re.search(r"movil|deposit|top-?up|account|\bdp\b|rept", t))


class IwcsDepositReader:
    def __init__(self, page: Any = None, *, search_graph: Any = None, scrape_graph: Any = None,
                 candidate_source: Optional[Callable[[str], list]] = None,
                 max_pages: int = 10, date_from: str = "01/01/2026",
                 lakehouse_uri: str = LAKEHOUSE_CAO):
        self._page = page
        self._search = search_graph
        self._scrape = scrape_graph
        self._candidate_source = candidate_source   # test seam: fn(phone) -> candidates
        self._max_pages = max_pages
        self._date_from = date_from
        self._uri = lakehouse_uri

    def _lazy_graphs(self):
        if self._search is None:
            from .search_subgraph import build_search_graph
            self._search = build_search_graph()
        if self._scrape is None:
            from .ledger_scrape_subgraph import build_ledger_scrape_graph
            self._scrape = build_ledger_scrape_graph()

    def read_customer(self, phone: str, expected_name: Optional[str] = None) -> dict:
        """{found, candidates}. `found` = the targeted search resolved this customer
        in IWCS. The write pipeline needs this: a customer we could NOT resolve has
        no account to credit, so it must HOLD rather than post. Read-only re money."""
        self._lazy_graphs()
        # 1. targeted search — land on THIS customer (fail-closed name gate inside).
        s = self._search.invoke({"phone": phone, "expected_name": expected_name, "page": self._page})
        if not s.get("found"):
            # customer not resolvable / not enrolled -> no IWCS state for them yet.
            return {"found": False, "candidates": []}
        # 2. scrape their Balance history -> upserts into iwcs_ledger (is_reconciled
        #    defaults 'false'; a re-scrape preserves in_progress/finished).
        self._scrape.invoke({"phone": phone, "account": phone, "page": self._page,
                             "date_from": self._date_from, "max_pages": self._max_pages})
        # 3. return the customer's still-outstanding DEPOSIT rows as candidates.
        return {"found": True, "candidates": self._read_candidates(phone)}

    def read_deposits(self, phone: str, expected_name: Optional[str] = None) -> list[dict]:
        """Back-compat: just the candidates (the reconcile subgraph's contract)."""
        return self.read_customer(phone, expected_name)["candidates"]

    def _read_candidates(self, phone: str) -> list[dict]:
        if self._candidate_source is not None:
            return list(self._candidate_source(phone))
        digits = re.sub(r"\D", "", str(phone or ""))
        try:
            import lancedb
            tbl = lancedb.connect(self._uri).open_table(_LEDGER_TABLE)
            rows = tbl.search().where(
                f"customer_phone = '{digits}' AND is_reconciled != 'finished'"
            ).limit(500).to_list()
        except Exception as err:
            log.warning("reconcile_reader: candidate read failed for %s (%s)", digits, err)
            return []
        out = []
        for r in rows:
            if not _is_deposit(r.get("tx_type")) or int(r.get("credit_cents") or 0) <= 0:
                continue
            out.append({
                "row_key": r.get("row_key") or f"{r.get('customer_account')}:{r.get('transaction_id')}",
                "transaction_id": r.get("transaction_id"),
                "credit_cents": int(r.get("credit_cents") or 0),
                "description": r.get("description"),
            })
        return out
