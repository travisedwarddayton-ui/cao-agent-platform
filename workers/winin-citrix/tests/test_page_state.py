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


class TestMoneyFormIdentity:
    """The pre-commit gate must refuse to click money coords on the wrong page.

    verify_form_visible runs many nodes before the click and is a schema-driven
    OCR read of specific FIELDS. This is an independent assertion from the page's
    own heading anchor, taken at the last possible moment — and `adjust_balance`
    was not even a recognised shape until 2026-07-27, so the money form itself
    read as `unknown` and nothing noticed.
    """

    def _gate(self, screen, monkeypatch):
        from winin_worker import deposit_subgraph as ds

        class Obs:
            def __init__(self, s): self.screen = s
        monkeypatch.setattr("winin_worker.page_state.observe_page",
                            lambda _p, **kw: Obs(screen))
        state = {
            "page": object(), "amount": 25.0, "idempotency_key": "WININ-X",
            "coords": {"amount_input": (600, 440), "adjust_account_button": (700, 620)},
            "_tx_class_verified": ds.TRANSACTION_CLASS,
            "_tx_type_verified": ds.TRANSACTION_TYPE,
            "balance_before": 10.0, "_live_grounded": True,
        }
        return ds.assert_ready_to_post(state)

    def test_refuses_on_the_wrong_page(self, monkeypatch) -> None:
        out = self._gate("balance_history", monkeypatch)
        assert out.get("error"), "must refuse when the page is not the money form"
        assert "page identity" in out["error"]

    def test_refuses_on_customer_search(self, monkeypatch) -> None:
        out = self._gate("search", monkeypatch)
        assert out.get("error") and "adjust_balance" in out["error"]

    def test_allows_the_money_form(self, monkeypatch) -> None:
        """On the right page the gate must not block on identity grounds."""
        out = self._gate("adjust_balance", monkeypatch)
        assert "page identity" not in (out.get("error") or "")

    def test_unreadable_identity_does_not_block(self, monkeypatch) -> None:
        """Best-effort: this is an ADDITIONAL check, not a replacement for
        verify_form_visible. An unreadable page must not veto a post whose other
        gates all pass — only a confident WRONG page does."""
        from winin_worker import deposit_subgraph as ds
        monkeypatch.setattr("winin_worker.page_state.observe_page",
                            lambda _p, **kw: (_ for _ in ()).throw(RuntimeError("boom")))
        state = {
            "page": object(), "amount": 25.0, "idempotency_key": "WININ-X",
            "coords": {"amount_input": (600, 440), "adjust_account_button": (700, 620)},
            "_tx_class_verified": ds.TRANSACTION_CLASS,
            "_tx_type_verified": ds.TRANSACTION_TYPE,
            "balance_before": 10.0, "_live_grounded": True,
        }
        out = ds.assert_ready_to_post(state)
        assert "page identity" not in (out.get("error") or "")


class TestWrongCustomerGuardIsArmed:
    """The guard is only real if a mismatch actually stops the scrape.

    verify_and_store files every row under the REQUESTED phone, not the customer
    on screen, so landing on the wrong customer writes one person's transactions
    under another's account with ok=1 and no trace. ensure_page has always
    accepted expected_account; until the account map existed, nothing could
    supply it and the check never ran.
    """

    def test_mismatch_stops_the_scrape_before_any_row_is_stored(self) -> None:
        from winin_worker.ledger_scrape_subgraph import open_balance_history

        class P:
            def __init__(self): self.mouse = self
            def click(self, *a): pass
            def wait_for_timeout(self, *a): pass
            def screenshot(self): return b""
            def list_windows(self): return []

        # on screen: account 999999999 — not the customer we asked for
        import winin_worker.page_state as ps
        orig = ps.observe_page
        ps.observe_page = lambda _p, **kw: ps.PageObservation(
            screen="balance_history", account="999999999")
        try:
            st = open_balance_history({"page": P(), "phone": "7879556328",
                                       "expected_account": "217718322"})
        finally:
            ps.observe_page = orig
        assert st.get("error"), "a wrong-customer page must stop the scrape"
        assert "WRONG CUSTOMER" in st["error"]

    def test_unknown_customer_does_not_block(self) -> None:
        """No mapping yet -> behave exactly as before. An unseen customer must
        not become un-processable."""
        from winin_worker.ledger_scrape_subgraph import open_balance_history

        class P:
            def __init__(self): self.mouse = self
            def click(self, *a): pass
            def wait_for_timeout(self, *a): pass
            def screenshot(self): return b""
            def list_windows(self): return []

        import winin_worker.page_state as ps
        orig = ps.observe_page
        ps.observe_page = lambda _p, **kw: ps.PageObservation(
            screen="balance_history", account="123456789")
        try:
            st = open_balance_history({"page": P(), "phone": "7870000000"})
        finally:
            ps.observe_page = orig
        assert not st.get("error")


class TestDateBoundedWalk:
    """Stop when the evidence says we are past the deposit, not at a fixed depth.

    IWCS lists NEWEST first, so a deposit's matching credit is never older than
    the deposit. Once a page's oldest row is comfortably older than the date we
    came for, no remaining page can hold the match — that is a proof, unlike the
    fixed base+pitch ceiling it replaces, which stopped at an arbitrary depth and
    reported it as the end.

    Measured over 761 historical reconciliations: matched credits sit at median
    recency rank 17 (page 2), p90 44, p99 86.
    """

    from winin_worker.ledger_scrape_subgraph import _oldest_value_date as _oldest

    class _R:
        def __init__(self, d): self.value_date = d

    def test_oldest_date_on_a_page(self) -> None:
        from datetime import date
        rows = [self._R("07/27/2026"), self._R("07/25/2026"), self._R("07/26/2026")]
        assert TestDateBoundedWalk._oldest(rows) == date(2026, 7, 25)

    def test_an_undateable_page_returns_None(self) -> None:
        """Critical: None means DO NOT STOP. A page we cannot date is not evidence
        that we have gone far enough — stopping on it would be the truncation bug
        wearing a different hat."""
        assert TestDateBoundedWalk._oldest([self._R("bad"), self._R("")]) is None

    def test_partially_garbled_page_still_dates(self) -> None:
        from datetime import date
        rows = [self._R("07/27/2026"), self._R("07/18/2026 Account"), self._R("")]
        assert TestDateBoundedWalk._oldest(rows) == date(2026, 7, 27)
