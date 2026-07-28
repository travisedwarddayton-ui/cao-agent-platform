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


def _row_shape_from_mirror(r: dict):
    """Apply the parse-time shape check to a row read back from the mirror.

    Rebuilds the minimal RawLedgerRow the checker needs, so one implementation of
    "is this field the shape its column promises" serves both the scrape and the
    read.
    """
    from .ledger_parse import RawLedgerRow, row_shape_ok
    return row_shape_ok(RawLedgerRow(
        transaction_id=str(r.get("transaction_id") or ""),
        value_date=r.get("value_date"), tx_type=r.get("tx_type"),
        reference=r.get("reference"), ext_reference=r.get("ext_reference"),
        description=r.get("description"), created_by_user=r.get("created_by_user"),
        ccy=r.get("ccy"), debit_amount=None, credit_amount=None,
        current_balance=None, withdrawal_balance=None, trading_balance=None))


def _is_deposit(tx_type: Optional[str]) -> bool:
    """Is this tx_type an ATH deposit class?

    THE single deposit classifier — reconcile._is_deposit_credit delegates here so
    one money concept has one definition. It must therefore be correct on its own,
    not merely correct in the two places that happen to also check credit/debit
    direction.

    Reversal vocabulary is excluded explicitly. Bare "account" matches the deposit
    pattern, so 'Account down' and its OCR transposition 'down Account' (a real row
    in the mirror) came back True. Both current callers survive that by requiring
    credit_cents > 0, but a classifier that calls a reversal a deposit is a trap
    for the next caller who reasonably trusts it. Compared against the analytics
    categoriser over all 3,759 mirror rows, this was the ONLY disagreement.
    """
    t = (tx_type or "").lower()
    if t.startswith("stake"):
        return False
    words = set(re.findall(r"[a-z]+", t))
    if "down" in words:                     # a reversal, whatever the word order
        return False
    if "account" in words and "return" in words:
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

    _stop_before = None          # set per item by the pipeline; None = full walk

    def for_deposit_date(self, day):
        """Scope the next read to a deposit's date. Returns self for chaining."""
        self._stop_before = day
        return self

    def read_customer(self, phone: str, expected_name: Optional[str] = None) -> dict:
        """{found, candidates}. `found` = the targeted search resolved this customer
        in IWCS. The write pipeline needs this: a customer we could NOT resolve has
        no account to credit, so it must HOLD rather than post. Read-only re money."""
        self._lazy_graphs()
        # 1. targeted search — land on THIS customer (fail-closed name gate inside).
        # require_expectation=False — this leg READS, it does not post. Many
        # ATH-Móvil emails carry no customer name ("null null"), and the strict
        # money-path rule (nothing to compare against -> refuse) then blocks the
        # mirror refresh for those customers, so their deposits can never
        # reconcile at all. Measured 2026-07-27: after the name-vs-lookup fix,
        # EVERY remaining verify_match failure on this path was this one mode --
        # "customer on screen is 'Pedro Alamo' / 'Hector Luis F' but the email
        # expected None" -- and the cron re-ran the identical refusal every tick.
        # Identity here is phone-exact + single result, which is what a ledger
        # read needs. A name that IS present and DIFFERENT still refuses, in
        # both modes. The strict rule belongs to the leg that posts money
        # (deposit_subgraph, which keeps the default), not to the legs that read.
        s = self._search.invoke({"phone": phone, "expected_name": expected_name,
                                 "require_expectation": False, "page": self._page})
        if not s.get("found"):
            # CARRY THE REASON. Dropping it here is why every hold on this path
            # read "could not confirm this deposit against IWCS" -- true, useless,
            # and identical whether the customer does not exist, the session died,
            # or the page never rendered. Those need different responses from an
            # operator, and the search graph already knows which one it was.
            return {"found": False, "candidates": [],
                    "reason": s.get("error") or "customer did not resolve in IWCS",
                    # AND carry the KIND, not just the words. The caller routes on
                    # this: an outage must never be recorded as a verdict about the
                    # customer, however well the reason string reads.
                    "session_unavailable": bool(s.get("session_unavailable")),
                    "landing": s.get("landing")}
        # 2. scrape their Balance history -> upserts into iwcs_ledger (is_reconciled
        #    defaults 'false'; a re-scrape preserves in_progress/finished).
        # Bound the walk by the DEPOSIT'S OWN DATE when we know it. IWCS is
        # newest-first, so once pages are older than the deposit the match cannot
        # be there. Without a date we fall back to walking the full depth.
        self._scrape.invoke({"phone": phone, "account": phone, "page": self._page,
                             "date_from": self._date_from, "max_pages": self._max_pages,
                             "stop_before_date": self._stop_before})
        # 3. return the customer's still-outstanding DEPOSIT rows as candidates.
        return {"found": True, "candidates": self._read_candidates(phone), "reason": None}

    def read_deposits(self, phone: str, expected_name: Optional[str] = None) -> list[dict]:
        """Back-compat: just the candidates (the reconcile subgraph's contract)."""
        return self.read_customer(phone, expected_name)["candidates"]

    @staticmethod
    def _claimed_refs(db, digits: str) -> set:
        """Every `reconciled_ref` already claimed by a reconciled deposit email.

        Both key shapes are returned — `row_key` ("phone:txn") written by this
        pipeline, and the bare `transaction_id` written by the 2026-07-25 batch —
        so the caller can match a credit on either. Scoped to this customer's
        phone, so it stays a small read on the money path.
        """
        rows = (db.open_table("sportsbook_emails").search()
                .where(f"reconciled = true AND phone = '{digits}'")
                .limit(5000).to_list())
        return {str(r.get("reconciled_ref")) for r in rows if r.get("reconciled_ref")}

    def _read_candidates(self, phone: str) -> list[dict]:
        if self._candidate_source is not None:
            return list(self._candidate_source(phone))
        digits = re.sub(r"\D", "", str(phone or ""))
        try:
            import lancedb
            db = lancedb.connect(self._uri)
            tbl = db.open_table(_LEDGER_TABLE)
            rows = tbl.search().where(
                f"customer_phone = '{digits}' AND is_reconciled != 'finished'"
            ).limit(500).to_list()
        except Exception as err:
            log.warning("reconcile_reader: candidate read failed for %s (%s)", digits, err)
            return []

        # DEFENCE IN DEPTH: drop any credit ALREADY REFERENCED by a reconciled
        # email, even when its is_reconciled flag says otherwise.
        #
        # `is_reconciled='finished'` is set by this pipeline. A one-off batch run of
        # sportsbook-analytics/reconcile.py on 2026-07-25 flipped 332 emails to
        # reconciled while marking nothing on the ledger, so those credits stayed
        # on offer here and a SECOND deposit could match a credit that was already
        # spoken for. That is not a double post — the write leg is unreachable on a
        # match — it is a false "already done": the second deposit is flipped clean
        # and its real money is never posted.
        #
        # The backfill repaired the 332, but a single flag is a single point of
        # failure for a money invariant. Cross-checking the emails means a future
        # desync degrades to "we skip a credit" (safe: the deposit stays
        # outstanding) rather than "we hand out a credit twice".
        try:
            claimed = self._claimed_refs(db, digits)
        except Exception as err:      # cross-check unavailable -> keep the flag-only behaviour
            log.warning("reconcile_reader: claimed-ref cross-check failed for %s (%s)",
                        digits, err)
            claimed = set()
        if claimed:
            before = len(rows)
            rows = [r for r in rows
                    if str(r.get("row_key")) not in claimed
                    and str(r.get("transaction_id")) not in claimed]
            if len(rows) != before:
                log.info("reconcile_reader: %s — dropped %d credit(s) already claimed "
                         "by a reconciled email", digits, before - len(rows))
        out = []
        for r in rows:
            if not _is_deposit(r.get("tx_type")) or int(r.get("credit_cents") or 0) <= 0:
                continue
            # TRUST GATE. Only arithmetic-and-shape-clean rows may settle a
            # deposit. `reconciled` here is the READ verdict (clean /
            # quarantined_math / quarantined_parse / unverifiable), not the claim
            # state — a quarantined row failed the running-balance check or a
            # field-shape check, so its amount or date is not trustworthy.
            #
            # Found by replaying history 2026-07-27: check_no_duplicate already
            # refuses to reason over non-clean rows, but this candidate reader did
            # not, so the MATCHER could settle a deposit against a row the
            # duplicate gate would have rejected. 199 unverifiable + 183
            # quarantined_math rows were in scope.
            if str(r.get("reconciled")) != "clean":
                log.info("reconcile_reader: %s — skipping txn %s, trust=%s (not clean)",
                         digits, r.get("transaction_id"), r.get("reconciled"))
                continue
            # SHAPE CHECK AT READ TIME, so the guard is RETROACTIVE.
            #
            # row_shape_ok runs in verify_and_store, which only sees rows as they
            # are scraped. Measured 2026-07-27: 126 of 3,759 mirror rows fail it,
            # and 29 of those are stored 'clean' -- rows the matcher trusts today
            # with a corrupt value_date or ccy. They keep that verdict until their
            # customer happens to be re-scraped, and a full re-scrape is ~47 hours
            # of session time.
            #
            # Checking here costs nothing and fixes every existing row at once. It
            # matters because value_date feeds the ATH clock comparison: a row whose
            # date bled into another column can still carry a plausible time and
            # match the wrong deposit.
            _ok, _why = _row_shape_from_mirror(r)
            if not _ok:
                log.info("reconcile_reader: %s — skipping txn %s, bad shape (%s)",
                         digits, r.get("transaction_id"), _why)
                continue
            out.append({
                "row_key": r.get("row_key") or f"{r.get('customer_account')}:{r.get('transaction_id')}",
                "transaction_id": r.get("transaction_id"),
                "credit_cents": int(r.get("credit_cents") or 0),
                "description": r.get("description"),
            })
        return out
