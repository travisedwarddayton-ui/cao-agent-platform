"""Tests for the reconcile subgraph (G10 Tier 3) — persistent-source backfill.

Engine-free: the transaction-history read goes through an injected fake reader and
navigation through a fake page, so the whole gate → open → read → match → verify flow
runs with no Xvfb, no IWCS, no network. Protects the GROUNDED guarantee: a missed
banner is recovered ONLY from an UNAMBIGUOUS match, never a guessed ref.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker import reconcile_subgraph as R  # noqa: E402
from winin_worker.reconcile_subgraph import (  # noqa: E402
    match_deposit,
    needs_reconcile,
    verify_reconcile_inputs,
    open_transaction_history,
    build_reconcile_graph,
)

CAL = {"balance_history": (819, 269)}


class FakePage:
    def __init__(self):
        self.clicks = []
    class _M:
        def __init__(self, p): self.p = p
        def click(self, x, y, *, button="left"): self.p.clicks.append((x, y))
    @property
    def mouse(self): return FakePage._M(self)
    def wait_for_timeout(self, ms): pass


class FakeReader:
    """Injected transaction-history reader. rows=None models the live-gated prod
    reader (region uncalibrated)."""
    def __init__(self, rows=None, avail=True):
        self._rows, self._a = rows, avail
    def available(self): return self._a
    def read_transaction_rows(self, page): return self._rows


def base_state(reader, **over):
    st = {
        "customer_name": "Abdiel Navarro", "amount": 130.0, "value_date": "04/22/2026",
        "trigger": "banner_unreadable", "coords": dict(CAL),
        "page": FakePage(), "reader": reader,
    }
    st.update(over)
    return st


ROW_MATCH = {"amount": 130.0, "value_date": "04/22/2026",
             "type": "MFCM: Top up of credit account - manual",
             "ledger_ref": "JO-86021", "balance_after": 130.75}


# ─── handoff predicate ───────────────────────────────────────────────────────


def test_needs_reconcile_predicate():
    assert needs_reconcile({"submitted": True, "error": "effect UNVERIFIED: ..."}) is True
    assert needs_reconcile({"submitted": True, "effect_verified": True, "ledger_ref": None}) is True
    assert needs_reconcile({"submitted": True, "effect_verified": True, "ledger_ref": "JO-1"}) is False
    assert needs_reconcile({"submitted": True, "error": "balance drift ..."}) is False  # decided reject
    assert needs_reconcile({"submitted": False}) is False


# ─── pure matching core ──────────────────────────────────────────────────────


def test_match_deposit_unambiguous_single():
    row, reason = match_deposit([ROW_MATCH], 130.0, "04/22/2026")
    assert row is ROW_MATCH and reason == ""


def test_match_deposit_zero_matches():
    row, reason = match_deposit([{"amount": 50.0, "value_date": "04/22/2026", "type": "credit"}],
                                130.0, "04/22/2026")
    assert row is None and "no credit transaction" in reason


def test_match_deposit_ambiguous_two_same():
    rows = [dict(ROW_MATCH), dict(ROW_MATCH)]
    row, reason = match_deposit(rows, 130.0, "04/22/2026")
    assert row is None and "ambiguous" in reason


def test_match_deposit_excludes_debit_and_wrong_day():
    rows = [
        {"amount": 130.0, "value_date": "04/22/2026", "type": "MFDM: Down of credit - manual"},  # debit
        {"amount": 130.0, "value_date": "04/19/2026", "type": "MFCM: Top up"},   # out of ±1 window
    ]
    row, reason = match_deposit(rows, 130.0, "04/22/2026")
    assert row is None


# ─── entry gate ──────────────────────────────────────────────────────────────


def test_entry_gate_requires_amount_identity_and_date():
    assert "invalid amount" in verify_reconcile_inputs(base_state(FakeReader(), amount=0)).get("error", "")
    assert "identity" in verify_reconcile_inputs(
        base_state(FakeReader(), customer_name=None, phone=None)).get("error", "")
    assert "value_date" in verify_reconcile_inputs(base_state(FakeReader(), value_date=None)).get("error", "")


def test_open_history_uncalibrated_coord_fails_closed():
    st = base_state(FakeReader(), coords={"balance_history": (0, 0)})
    out = open_transaction_history(verify_reconcile_inputs(st))
    assert "not calibrated" in out["error"]
    assert out["page"].clicks == []


# ─── full graph ──────────────────────────────────────────────────────────────


def test_reconcile_recovers_ref_on_unambiguous_match():
    out = build_reconcile_graph().invoke(base_state(FakeReader(rows=[ROW_MATCH])))
    assert out.get("error") is None
    assert out["reconciled"] is True
    assert out["ledger_ref"] == "JO-86021"
    assert out["page"].clicks == [(819, 269)]     # opened Balance history


def test_reconcile_fails_closed_when_history_unreadable():
    """Prod reader returns None (history region live-gated) → fail closed, no guess."""
    out = build_reconcile_graph().invoke(base_state(FakeReader(rows=None)))
    assert out.get("reconciled") is not True
    assert "could not read transaction history" in out["error"]


def test_reconcile_fails_closed_on_ambiguous_history():
    out = build_reconcile_graph().invoke(base_state(FakeReader(rows=[dict(ROW_MATCH), dict(ROW_MATCH)])))
    assert out.get("reconciled") is not True
    assert "ambiguous" in out["error"]


def test_reconcile_balance_after_cross_check_fails_closed():
    bad = dict(ROW_MATCH, balance_after=999.99)
    out = build_reconcile_graph().invoke(base_state(FakeReader(rows=[bad]), balance_after=130.75))
    assert out.get("reconciled") is not True
    assert "balance-after mismatch" in out["error"]


def test_reconcile_recovers_ref_from_raw_journal_text():
    row = {"amount": 130.0, "value_date": "04/22/2026", "type": "credit",
           "raw": "Journal posted. ID=81671", "balance_after": 130.75}
    out = build_reconcile_graph().invoke(base_state(FakeReader(rows=[row])))
    assert out["reconciled"] is True
    assert out["ledger_ref"] == "81671"


# ─── B4: broadened trigger — dispatch/crash/recovery outcomes ─────────────────


def test_needs_reconcile_covers_unknown_outcome_markers():
    # click raised — dispatched, never confirmed submitted
    assert needs_reconcile({"submit_dispatched": True,
                            "error": "submit dispatch error (money may have moved): x"}) is True
    # read after the click raised
    assert needs_reconcile({"submitted": True,
                            "error": "read_confirmation: boom (submit may have landed)"}) is True
    # a prior run's durable pending intent, recovered this run
    assert needs_reconcile({"submitted": True,
                            "error": "pending intent recovery: ..."}) is True


def test_needs_reconcile_ignores_clean_rejection_and_never_dispatched():
    # a decided rejection banner has none of the markers → NOT reconcile
    assert needs_reconcile({"submitted": True, "error": "Insufficient funds"}) is False
    # dispatched flag false and no submit → nothing happened
    assert needs_reconcile({"submit_dispatched": False}) is False
    assert needs_reconcile({}) is False


# ─── B5: value-date ±1 day tolerance ──────────────────────────────────────────


def test_match_deposit_tolerates_adjacent_day_skew():
    """A credit recorded one day off (midnight tz skew) still matches within ±1 day."""
    row = dict(ROW_MATCH, value_date="04/21/2026")     # deposit stamped 04/22
    got, reason = match_deposit([row], 130.0, "04/22/2026")
    assert got is row and reason == ""


def test_match_deposit_rejects_two_day_gap():
    row = dict(ROW_MATCH, value_date="04/20/2026")     # 2 days off → not a match
    got, reason = match_deposit([row], 130.0, "04/22/2026")
    assert got is None and "no credit transaction" in reason


def test_adjacent_same_amount_deposits_are_ambiguous_not_wrong_pick():
    """Two same-amount credits on adjacent days both fall in the ±1 window → the match is
    AMBIGUOUS and fails closed, never a wrong guess (uniqueness preserved)."""
    rows = [dict(ROW_MATCH, value_date="04/22/2026"), dict(ROW_MATCH, value_date="04/21/2026")]
    got, reason = match_deposit(rows, 130.0, "04/22/2026")
    assert got is None and "ambiguous" in reason
