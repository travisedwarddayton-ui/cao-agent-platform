"""phone -> IWCS account, so the wrong-customer check can finally fire.

ensure_page(expected_account=...) has existed since page_state was written and
has never been able to run, because nothing could supply the value.
iwcs_ledger.customer_account LOOKS like an account number but is the phone
repeated — the reader passes account=phone — so every row is filed under a key we
chose rather than the identity IWCS displays. That is the exact mislabelling the
check exists to prevent.
"""
from __future__ import annotations

import pytest

from winin_worker.account_map import AccountMap


@pytest.fixture()
def amap(tmp_path):
    return AccountMap(uri=str(tmp_path / "lance"))


class TestLearn:
    def test_learns_and_returns_the_account(self, amap) -> None:
        assert amap.learn("787-955-6328", "217718322") == 1
        assert amap.account_for("7879556328") == "217718322"

    def test_normalises_both_sides(self, amap) -> None:
        amap.learn("(787) 955-6328", "#217718322")
        assert amap.account_for("787.955.6328") == "217718322"

    def test_unknown_phone_is_None_not_an_error(self, amap) -> None:
        """A customer we have never scraped must degrade, never block."""
        assert amap.account_for("7870000000") is None

    def test_relearning_the_same_account_is_idempotent(self, amap) -> None:
        amap.learn("7879556328", "217718322")
        amap.learn("7879556328", "217718322")
        assert amap.account_for("7879556328") == "217718322"

    def test_a_CONFLICT_is_refused_not_overwritten(self, amap) -> None:
        """Two different IWCS accounts for one phone is either a duplicate
        customer or a mis-navigation. Both need a human; last-write-wins would
        quietly adopt whichever page we happened to land on last."""
        amap.learn("7879556328", "217718322")
        assert amap.learn("7879556328", "999999999") == 0
        assert amap.account_for("7879556328") == "217718322", "must keep the first"

    def test_blank_inputs_are_ignored(self, amap) -> None:
        assert amap.learn("", "217718322") == 0
        assert amap.learn("7879556328", "") == 0
