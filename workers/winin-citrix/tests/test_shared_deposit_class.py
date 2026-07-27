"""Two codebases decide "is this row a deposit?" — they must decide it identically.

G-07. The RPA worker (`reconcile_reader._is_deposit`) picks which IWCS credits may be
claimed against an ATH email. The LOB dashboard (`analytics._cat`) buckets the same
rows for Carlos. They were written months apart from different examples and drifted.

The fix that was DELIBERATELY NOT MADE
======================================
The obvious repair is a stored `tx_class` column, written once at scrape time. It was
rejected. A derived value frozen at write time never applies to rows already in the
lake, so every later correction silently splits the table into pre-fix and post-fix
halves. That exact anti-pattern was corrected three separate times on 2026-07-27 —
refunds parse on READ, the mirror shape check runs on READ, the account map resolves
on READ. Classification stays derived. This test is what keeps the two derivations
honest instead.

The direction trap
==================
`tx_type` alone does not tell you which way money moved. Measured over all 3,759
mirror rows:

    Account return        5 rows   $125.00 DEBIT    money out
    Account Return        1 row     $25.00 DEBIT    money out
    Account movil return  1 row     $25.00 CREDIT   money IN

Same word, both directions. So neither classifier may be trusted alone to decide
whether money moved — both consumers gate on the credit/debit columns, and this test
exists to stop a future caller from assuming otherwise.
"""
from __future__ import annotations

import os

import pytest

from winin_worker.reconcile_reader import _is_deposit

_ANALYTICS = os.path.join(os.path.dirname(__file__), "..", "..",
                          "sportsbook-analytics", "analytics.py")


_CACHE: dict = {}


def _load_cat():
    """The REAL `_cat`, lifted out of analytics.py by AST — not a copy of it.

    Importing the module outright pulls in pandas/lancedb, which this venv does not
    have, so every agreement test below skipped and the suite reported green while the
    G-07 invariant went unchecked. A guard that cannot fire is the failure mode this
    whole file exists to prevent; it does not get to have one of its own.

    Compiling just the function node keeps the assertion pointed at the live source
    text — edit `_cat` and this test sees the edit — with no dependency on the
    module's imports.
    """
    if "cat" in _CACHE:
        return _CACHE["cat"]
    assert os.path.exists(_ANALYTICS), f"analytics.py missing at {_ANALYTICS}"
    import ast
    tree = ast.parse(open(_ANALYTICS).read())
    node = next((n for n in tree.body
                 if isinstance(n, ast.FunctionDef) and n.name == "_cat"), None)
    assert node is not None, "analytics._cat has been renamed or removed"
    ns: dict = {"re": __import__("re")}
    exec(compile(ast.Module(body=[node], type_ignores=[]), _ANALYTICS, "exec"), ns)
    _CACHE["cat"] = ns["_cat"]
    return ns["_cat"]


# Every distinct tx_type observed in CAO.iwcs_ledger, 2026-07-27, with the call each
# classifier must make. Copied from the lake, not invented.
OBSERVED = [
    # (tx_type, is_deposit)
    ("Account movil", True),
    ("Account Movil", True),
    ("account movil", True),
    ("Deposit", True),
    ("DP", True),
    ("Top-up", True),
    ("Account rept", True),
    ("Account", True),
    # reversals and money-out — NOT deposits, whatever the word order
    ("Account down", False),
    ("down Account", False),          # a real OCR transposition in the mirror
    ("Account return", False),
    ("Account Return", False),
    ("Account movil return", False),  # credit-side, still not a deposit
    ("WD", False),
    ("Payment", False),
    ("Shop", False),
    # bets
    ("Stake", False),
    ("Stake Sport", False),
    ("Return", False),
    ("Voucher", False),
]


class TestWorkerClassifier:
    @pytest.mark.parametrize("tx_type,expected", OBSERVED)
    def test_matches_the_observed_vocabulary(self, tx_type: str, expected: bool) -> None:
        assert bool(_is_deposit(tx_type)) is expected, tx_type

    def test_word_order_does_not_flip_a_reversal(self) -> None:
        """'down Account' is 'Account down' read backwards by OCR. Before this, the
        bare 'account' pattern matched it and it came back a deposit — the single
        disagreement found across all 3,759 mirror rows."""
        assert _is_deposit("Account down") is _is_deposit("down Account") is False

    def test_none_and_empty_are_not_deposits(self) -> None:
        assert _is_deposit(None) is False and _is_deposit("") is False


class TestBothClassifiersAgree:
    """The G-07 invariant. If this fails, the dashboard and the money path disagree
    about what a deposit is, and only one of them is holding the customer's cash."""

    @pytest.mark.parametrize("tx_type,expected", OBSERVED)
    def test_analytics_agrees_row_for_row(self, tx_type: str, expected: bool) -> None:
        cat = _load_cat()
        assert (cat(tx_type) == "DEPOSIT") is expected is bool(_is_deposit(tx_type))

    def test_a_bet_payout_is_still_a_payout_not_a_withdrawal(self) -> None:
        """Guardrail on the fix itself: 'return' was added to the WITHDRAWAL pattern
        to catch account-level returns. A bare 'Return' is a BET PAYOUT and feeds LOB
        P&L — if it ever lands in WITHDRAWAL the margin number is wrong."""
        cat = _load_cat()
        assert cat("Return") == "RETURN"
        assert cat("Returned stake") == "RETURN"
        assert cat("Account return") == "WITHDRAWAL"
