"""Page identity is read from CONTENT, and a wrong page is never acted on.

Token fixtures are transcribed from real process-ledger frames captured on
2026-07-27 for customer 7874609517 — the same frames that exposed the failure
these tests exist to prevent (open_balance_history was called while the session
sat on Customer search, and reported the button "not found" because it genuinely
was not there).
"""
from __future__ import annotations

from dataclasses import dataclass

import pytest

from winin_worker.page_state import (
    PageStateError, ensure_page, observe_page,
)


@dataclass
class Tok:
    text: str
    cx: int
    cy: int


def _search_page(account: str = "217718322") -> list:
    """Real frame: heading 'Customer search', banner present, NO action row."""
    return [
        Tok("Search", 40, 126), Tok("Profile", 90, 126), Tok("Wallet", 140, 126),
        Tok("Customer", 60, 144), Tok("search", 130, 144),
        Tok("Account", 200, 180), Tok("number:", 260, 180), Tok(account, 340, 180),
        Tok("Username:", 60, 180), Tok("kikipr", 150, 180),
        Tok("Trading", 40, 216), Tok("balance:", 83, 216), Tok("0.00", 160, 216),
        Tok("Username:", 60, 270), Tok("First", 60, 288), Tok("name:", 110, 288),
    ]


def _details_page(account: str = "217718322") -> list:
    """Real frame: heading 'Customer details' + the y270 action row."""
    return [
        Tok("Customer", 60, 144), Tok("details", 130, 144),
        Tok("Account", 200, 180), Tok("number:", 260, 180), Tok(account, 340, 180),
        Tok("Back", 60, 270), Tok("to", 100, 270), Tok("search", 130, 270),
        Tok("Balance", 260, 270), Tok("history", 320, 270),
        Tok("Bet", 400, 270), Tok("history", 440, 270),
        Tok("Manage", 520, 270), Tok("vouchers", 590, 270),
    ]


def _balance_history_page(account: str = "217718322") -> list:
    return [
        Tok("Balance", 46, 144), Tok("history", 110, 144),
        Tok("Account", 200, 180), Tok("number:", 260, 180), Tok(account, 340, 180),
        Tok("Transaction", 60, 270), Tok("class:", 140, 270),
    ]


def _blank_page() -> list:
    return [Tok("10.101.114.34:8080/iwcs/jsps/cs/profile/details.faces", 400, 64)]


class FakePage:
    """Records clicks and serves a scripted sequence of screens."""

    def __init__(self, screens: list):
        self._screens = list(screens)
        self.clicks: list = []
        self.mouse = self

    def click(self, x, y):
        self.clicks.append((x, y))
        if len(self._screens) > 1:      # a click advances to the next scripted screen
            self._screens.pop(0)

    def wait_for_timeout(self, _ms):
        pass

    def tokens(self, _page):
        return self._screens[0]


class TestObserve:
    def test_identifies_each_page_by_content(self) -> None:
        for tokens, want in ((_search_page(), "search"),
                             (_details_page(), "details"),
                             (_balance_history_page(), "balance_history")):
            obs = observe_page(None, tokens_fn=lambda _p, t=tokens: t)
            assert obs.screen == want

    def test_reads_the_account_number(self) -> None:
        obs = observe_page(None, tokens_fn=lambda _p: _details_page("999888777"))
        assert obs.account == "999888777"

    def test_blank_page_is_an_observation_not_a_crash(self) -> None:
        """A title-less, content-less page must report None, not raise."""
        obs = observe_page(None, tokens_fn=lambda _p: _blank_page())
        assert obs.screen is None


class TestTheBugThisPrevents:
    def test_search_page_is_not_mistaken_for_details(self) -> None:
        """THE 2026-07-27 FAILURE. The window title still said 'Balance history'
        while the page was Customer search; a title-based check called it 'right
        page'. Content says otherwise, unambiguously."""
        obs = observe_page(None, tokens_fn=lambda _p: _search_page())
        assert obs.screen == "search"
        assert obs.screen != "details"

    def test_wrong_customer_fails_immediately(self) -> None:
        """Right kind of page, wrong person. verify_and_store labels rows with the
        REQUESTED phone, so proceeding here files one customer's transactions
        under another's account. Must raise, never navigate around it."""
        page = FakePage([_details_page("111111111")])
        with pytest.raises(PageStateError, match="WRONG CUSTOMER"):
            ensure_page(page, "details", expected_account="217718322",
                        tokens_fn=page.tokens)
        assert page.clicks == [], "must not act on a wrong-customer page"


class TestEnsurePage:
    def test_already_there_does_nothing(self) -> None:
        page = FakePage([_balance_history_page()])
        obs = ensure_page(page, "balance_history", tokens_fn=page.tokens)
        assert obs.screen == "balance_history"
        assert page.clicks == []

    def test_navigates_details_to_balance_history(self) -> None:
        page = FakePage([_details_page(), _balance_history_page()])
        obs = ensure_page(page, "balance_history", tokens_fn=page.tokens)
        assert obs.screen == "balance_history"
        assert page.clicks, "should have clicked the Balance history action"

    def test_no_route_to_details_fails_closed(self) -> None:
        """Reaching details needs a customer QUERY, which is the search graph's
        job. This must refuse rather than click hopefully."""
        page = FakePage([_search_page()])
        with pytest.raises(PageStateError, match="no route"):
            ensure_page(page, "details", tokens_fn=page.tokens)

    def test_gives_up_and_fails_closed(self) -> None:
        page = FakePage([_blank_page()])       # never changes however we click
        with pytest.raises(PageStateError, match="could not reach"):
            ensure_page(page, "search", max_steps=2, tokens_fn=page.tokens)

    def test_error_names_what_it_actually_saw(self) -> None:
        """A diagnosis you can act on beats 'button not found'."""
        page = FakePage([_search_page()])
        with pytest.raises(PageStateError) as e:
            ensure_page(page, "details", tokens_fn=page.tokens)
        assert "search" in str(e.value)


class TestDiscoveredShapes:
    """Every shape harvested from CAO.winin_process_ledger (89 frames / 53 situations).

    adjust_balance and transactions_search were OBSERVED live yet previously
    unclassifiable — the money form itself read as `unknown`.
    """

    @pytest.mark.parametrize("heading,want", [
        ("Customer details Quick find", "details"),
        ("Customer search", "search"),
        ("Balance history Quick find (s)", "balance_history"),
        ("Balance history Quick find", "balance_history"),
        ("Adjust balance Quick find", "adjust_balance"),
        ("Customer detai Transactions search Quick find", "transactions_search"),
    ])
    def test_every_observed_heading_classifies(self, heading: str, want: str) -> None:
        toks = [Tok(w, 60 + i * 40, 144) for i, w in enumerate(heading.split())]
        assert observe_page(None, tokens_fn=lambda _p: toks).screen == want

    def test_transitional_frame_prefers_the_page_being_entered(self) -> None:
        """A mid-navigation frame carries TWO headings; the more specific must win
        so we do not act on the page we are leaving."""
        h = "Customer detai Transactions search Quick find"
        toks = [Tok(w, 60 + i * 40, 144) for i, w in enumerate(h.split())]
        assert observe_page(None, tokens_fn=lambda _p: toks).screen == "transactions_search"
