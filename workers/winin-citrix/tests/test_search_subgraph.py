"""Offline tests for the deterministic customer SEARCH subgraph.

Engine-free: effecting goes through an injected fake `page` (mouse/keyboard/
list_windows) and the read boundary through an injected fake `reader`, so the
whole assert-page → type-phone → classify-landing → open-row → name-match flow
runs with no Xvfb, no IWCS, no Anthropic, no network.

Protects the GROUNDED guarantees:
  • search is the quick-box "type digits → Enter" lookup (verify_customer flow)
  • branches on the window title: direct details vs results-list vs not-found
  • name-match is a hard money-safety gate — mismatch/unreadable → fail closed
  • uncalibrated coords / no-digits / wrong start page → fail fast, no clicks
"""
from __future__ import annotations

import pathlib
import sys

import pytest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker import search_subgraph as S  # noqa: E402
from winin_worker.search_subgraph import (  # noqa: E402
    classify_screen,
    name_matches,
    _digits,
    init_search,
    assert_on_search_page,
    enter_phone,
    classify_landing,
    verify_result_set,
    open_result_if_list,
    verify_match,
)

CAL = {"quick_search_box": (168, 317), "result_row1_open": (13, 231)}

SEARCH_T   = ["Integrated Wallet :: Customer search"]
RESULTS_T  = ["Integrated Wallet :: Customer search results"]
DETAILS_T  = ["Integrated Wallet :: Customer details"]


# ─── fakes ──────────────────────────────────────────────────────────────────


class _Mouse:
    def __init__(self, page): self.page = page
    def click(self, x, y, *, button="left"):
        self.page.clicks.append((x, y))
        if self.page.row_open_xy == (x, y) and self.page.after_row_open is not None:
            self.page.titles = list(self.page.after_row_open)
    def move(self, x, y): self.page.moves.append((x, y))


class _Kbd:
    def __init__(self, page): self.page = page
    def type(self, text, *, delay=20): self.page.typed.append(text)
    def press(self, key):
        self.page.presses.append(key)
        if key == "Return" and self.page.after_submit is not None:
            self.page.titles = list(self.page.after_submit)


class FakePage:
    """Records clicks/types/presses; window titles transition on submit (Return)
    and on clicking the results row-open coord — mimicking IWCS navigation."""

    def __init__(self, *, start=None, after_submit=None,
                 after_row_open=None, row_open_xy=(13, 231)):
        self.titles = list(start if start is not None else SEARCH_T)
        self.after_submit = after_submit
        self.after_row_open = after_row_open
        self.row_open_xy = row_open_xy
        self.clicks: list = []
        self.moves: list = []
        self.typed: list = []
        self.presses: list = []
        self.waits: list = []
        self.mouse = _Mouse(self)
        self.keyboard = _Kbd(self)

    def list_windows(self): return list(self.titles)
    def wait_for_timeout(self, ms): self.waits.append(ms)


class FakeRead:
    def __init__(self, fields, ok, reason=""):
        self.fields, self.ok, self.reason = fields, ok, reason


class FakeReader:
    def __init__(self, name=None, balance=None, ok=True, reason="", avail=True, result_count=None):
        self._n, self._b, self._ok, self._r, self._a = name, balance, ok, reason, avail
        self._rc = result_count
    def available(self): return self._a
    def read_balance(self, page):
        return FakeRead({"customer_name": self._n, "balance": self._b}, self._ok, self._r)
    def read_result_count(self, page): return self._rc


NODES = [init_search, assert_on_search_page, enter_phone,
         classify_landing, verify_result_set, open_result_if_list, verify_match]


def run_flow(state):
    for n in NODES:
        state = n(state)
    return state


def base_state(page, reader=None, **over):
    st = {
        "phone": "787-347-4976",
        "expected_name": "Abdiel Navarro",
        "page": page,
        "coords": dict(CAL),
    }
    if reader is not None:
        st["reader"] = reader
    st.update(over)
    return st


# ─── pure helpers ───────────────────────────────────────────────────────────


def test_classify_screen_precedence_and_none():
    assert classify_screen(RESULTS_T) == "results"      # not shadowed by "search"
    assert classify_screen(SEARCH_T) == "search"
    assert classify_screen(DETAILS_T) == "details"
    assert classify_screen(["Integrated Wallet :: Login"]) == "login"
    assert classify_screen(["Mozilla Firefox"]) is None
    assert classify_screen([]) is None


def test_name_matches_gate():
    assert name_matches("Abdiel Navarro", "Abdiel Navarro")
    assert name_matches("ABDIEL  NAVARRO", "abdiel navarro")          # case/space
    assert name_matches("Abdiel Luis Navarro", "Abdiel Navarro")      # extra middle
    assert name_matches("Navarro Abdiel", "Abdiel Navarro")           # order-insensitive
    assert name_matches("Abdiel Navarro", None)                       # no expectation
    assert not name_matches("John Smith", "Abdiel Navarro")           # different person
    assert not name_matches(None, "Abdiel Navarro")                   # unreadable
    assert not name_matches("Abdiel", "Abdiel Navarro")               # only first name


def test_digits_strip():
    assert _digits("787-347-4976") == "7873474976"
    assert _digits("(787) 347 4976") == "7873474976"
    assert _digits("abc") == ""


# ─── flow: happy paths ──────────────────────────────────────────────────────


def test_happy_direct_details():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", balance=8.28)))
    assert st.get("error") is None
    assert st["found"] is True
    assert st["on_customer_details"] is True
    assert st["customer"] == "Abdiel Navarro"
    assert st["balance"] == 8.28
    assert st["landing"] == "details"
    # typed the phone digits and submitted with Enter; clicked only the quick box
    assert page.typed == ["7873474976"]
    assert "Return" in page.presses and "ctrl+a" in page.presses
    assert page.clicks == [(168, 317)]


def test_happy_via_results_list_opens_row1():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", balance=0.0, result_count=1)))
    assert st.get("error") is None
    assert st["found"] is True
    assert st["landing"] == "results"
    assert st["result_count"] == 1
    # opened the first result row
    assert (13, 231) in page.clicks


def test_results_zero_matches_fails_closed():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", result_count=0)))
    assert st["found"] is False
    assert "0 results" in st["error"]
    assert (13, 231) not in page.clicks          # never opened a row


def test_results_multiple_matches_refuses_to_guess():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", result_count=3)))
    assert st["found"] is False
    assert "ambiguous" in st["error"] and "3 results" in st["error"]
    assert (13, 231) not in page.clicks          # refused to open a row


def test_results_uncalibrated_count_fails_closed():
    """Production reader returns None (search_results region live-gated) → the gate
    fails closed on a results list rather than blindly opening row 1."""
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", result_count=None)))
    assert st["found"] is False
    assert "could not verify the result set" in st["error"]
    assert (13, 231) not in page.clicks


def test_no_expected_name_accepts_any_named_customer():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Whoever Loaded"), expected_name=None))
    assert st.get("error") is None
    assert st["found"] is True
    assert st["customer"] == "Whoever Loaded"


# ─── flow: fail-closed paths ────────────────────────────────────────────────


def test_not_found_stays_on_search():
    page = FakePage(after_submit=SEARCH_T)   # lookup returned nothing
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro")))
    assert st["found"] is False
    assert "did not resolve" in st["error"]
    assert page.clicks == [(168, 317)]        # never clicked a result row


def test_name_mismatch_fails_closed():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Someone Else"),
                             expected_name="Abdiel Navarro"))
    assert st["found"] is False
    assert "mismatched customer" in st["error"]
    assert st["customer"] == "Someone Else"   # captured, but not accepted


def test_unreadable_name_fails_closed():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(ok=False, name=None, reason="region uncalibrated")))
    assert st["found"] is False
    assert st["name_read_quality"] == "empty"
    assert "cannot verify identity" in st["error"]


def test_garbled_name_diagnosed_not_called_mismatch():
    """A region-miss reading digits/symbols must be diagnosed as a calibration miss
    (fail closed), NOT mislabelled a wrong-customer mismatch (the name region is
    provisional — a misaligned read must not masquerade as a different person)."""
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="999888777"),
                             expected_name="Abdiel Navarro"))
    assert st["found"] is False
    assert st["name_read_quality"] == "garbled"
    assert "calibration miss" in st["error"]
    assert "mismatched customer" not in st["error"]


def test_results_open_but_not_details_fails_closed():
    page = FakePage(after_submit=RESULTS_T, after_row_open=RESULTS_T)  # row-open didn't navigate
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro", result_count=1)))
    assert st["found"] is False
    assert "did not reach Customer details" in st["error"]


def test_uncalibrated_coords_fail_fast_no_effecting():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro"),
                             coords={"quick_search_box": (0, 0), "result_row1_open": (0, 0)}))
    assert st["found"] is False
    assert "not calibrated" in st["error"]
    assert page.typed == [] and page.clicks == []   # never touched the UI


def test_no_digits_fail_fast():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro"), phone="no-digits-here"))
    assert st["found"] is False
    assert "no digits" in st["error"]
    assert page.typed == []


def test_wrong_start_page_fails_closed():
    page = FakePage(start=DETAILS_T, after_submit=DETAILS_T)  # not on Customer search
    st = run_flow(base_state(page, FakeReader(name="Abdiel Navarro")))
    assert st["found"] is False
    assert "Customer search page" in st["error"]
    assert page.typed == []                          # never typed the phone


# ─── compiled graph smoke (needs langgraph) ─────────────────────────────────


def test_compiled_graph_happy_smoke():
    pytest.importorskip("langgraph")
    graph = S.build_search_graph()
    page = FakePage(after_submit=DETAILS_T)
    out = graph.invoke(base_state(page, FakeReader(name="Abdiel Navarro", balance=8.28)))
    assert out["found"] is True
    assert out["customer"] == "Abdiel Navarro"
