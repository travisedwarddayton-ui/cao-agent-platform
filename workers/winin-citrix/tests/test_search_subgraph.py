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
    retry_on_home_phone,
    classify_landing,
    verify_result_set,
    open_result_if_list,
    verify_match,
)

CAL = {"quick_search_box": (186, 383), "mobile_phone_field": (544, 403),
       "search_button": (451, 519), "result_row1_open": (13, 231)}

# What field_locator.locate_form returns on the live console, injected so tests
# exercise the graph without OCR, a screenshot or a display.
FORM = {"Mobile phone": (481, 491), "Home phone": (481, 467),
        "Last name": (481, 395), "Search": (451, 608)}


def fake_locator(form=FORM):
    """state -> located form dict. None models 'anchor not found'."""
    return lambda _state: form

SEARCH_T   = ["Integrated Wallet :: Customer search"]
RESULTS_T  = ["Integrated Wallet :: Customer search results"]
DETAILS_T  = ["Integrated Wallet :: Customer details"]


# ─── fakes ──────────────────────────────────────────────────────────────────


class _Mouse:
    def __init__(self, page): self.page = page
    def click(self, x, y, *, button="left"):
        self.page.clicks.append((x, y))
        if self.page.submit_xy == (x, y) and self.page.after_submit is not None:
            self.page.titles = list(self.page.after_submit)
        if self.page.row_open_xy == (x, y) and self.page.after_row_open is not None:
            self.page.titles = list(self.page.after_row_open)
    def move(self, x, y): self.page.moves.append((x, y))


class _Kbd:
    def __init__(self, page): self.page = page
    def type(self, text, *, delay=20): self.page.typed.append(text)
    def press(self, key):
        self.page.presses.append(key)
        # Submission is a Search-button CLICK now; Return no longer navigates.


class FakePage:
    """Records clicks/types/presses; window titles transition on submit (Return)
    and on clicking the results row-open coord — mimicking IWCS navigation."""

    def __init__(self, *, start=None, after_submit=None,
                 after_row_open=None, row_open_xy=(13, 231),
                 submit_xy=(451, 608)):
        self.titles = list(start if start is not None else SEARCH_T)
        self.after_submit = after_submit
        self.after_row_open = after_row_open
        self.row_open_xy = row_open_xy
        self.submit_xy = submit_xy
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
         classify_landing, retry_on_home_phone, classify_landing,
         verify_result_set, open_result_if_list, verify_match]


def run_flow(state):
    for n in NODES:
        state = n(state)
    return state


def base_state(page, reader=None, **over):
    st = {
        "phone": "555-555-0199",
        "expected_name": "Sample Customer",
        "page": page,
        "coords": dict(CAL),
        "locate_form_fn": fake_locator(),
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
    assert name_matches("Sample Customer", "Sample Customer")
    assert name_matches("ABDIEL  NAVARRO", "abdiel navarro")          # case/space
    assert name_matches("Sample Luis Customer", "Sample Customer")      # extra middle
    assert name_matches("Customer Sample", "Sample Customer")           # order-insensitive
    # No expectation → FAIL CLOSED on the money path (changed 2026-07-27, see below).
    assert not name_matches("Sample Customer", None)
    # …unless the caller opts out EXPLICITLY, which makes the exemption visible at
    # the call site instead of hidden inside the comparator.
    assert name_matches("Sample Customer", None, require_expectation=False)
    assert not name_matches("John Smith", "Sample Customer")           # different person
    assert not name_matches(None, "Sample Customer")                   # unreadable
    # Tolerant policy (2026-07-22): a first-name match now suffices — phone-exact
    # + single-match is the identity gate and IWCS truncates the display.
    assert name_matches("Sample", "Sample Customer")                   # first name matches


def test_digits_strip():
    assert _digits("555-555-0199") == "5555550199"
    assert _digits("(555) 555 0199") == "5555550199"
    assert _digits("abc") == ""


# ─── flow: happy paths ──────────────────────────────────────────────────────


def test_happy_direct_details():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", balance=8.28)))
    assert st.get("error") is None
    assert st["found"] is True
    assert st["on_customer_details"] is True
    assert st["customer"] == "Sample Customer"
    assert st["balance"] == 8.28
    assert st["landing"] == "details"
    # typed the phone digits and submitted with Enter; clicked only the quick box
    assert page.typed == ["5555550199"]
    assert "ctrl+a" in page.presses
    # Phone goes into the Mobile phone field, then the Search button is clicked.
    assert page.clicks == [FORM["Mobile phone"], FORM["Search"]]


def test_happy_via_results_list_opens_row1():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", balance=0.0, result_count=1)))
    assert st.get("error") is None
    assert st["found"] is True
    assert st["landing"] == "results"
    assert st["result_count"] == 1
    # opened the first result row
    assert (13, 231) in page.clicks


def test_results_zero_matches_fails_closed():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", result_count=0)))
    assert st["found"] is False
    assert "0 results" in st["error"]
    assert (13, 231) not in page.clicks          # never opened a row


def test_results_multiple_matches_refuses_to_guess():
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", result_count=3)))
    assert st["found"] is False
    assert "ambiguous" in st["error"] and "3 results" in st["error"]
    assert (13, 231) not in page.clicks          # refused to open a row


def test_results_uncalibrated_count_fails_closed():
    """Production reader returns None (search_results region live-gated) → the gate
    fails closed on a results list rather than blindly opening row 1."""
    page = FakePage(after_submit=RESULTS_T, after_row_open=DETAILS_T, row_open_xy=(13, 231))
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", result_count=None)))
    assert st["found"] is False
    assert "could not verify the result set" in st["error"]
    assert (13, 231) not in page.clicks


def test_no_expected_name_HOLDS_instead_of_accepting_anyone():
    """A gate that cannot compare must not report a pass.

    This test asserted the opposite until 2026-07-27, when the ledger was measured:
    106 of 968 `verify_match` executions ran with no `expected_name`, and the gate
    passed every one without comparing anything. Of the 581 that PASSED, 18 had a
    customer on screen unrelated to the deposit — `Angel Ortiz` for a deposit
    expecting `Enrique Vazquez`, `Kelvin Colon` for `Gustavo Herrera`,
    `Juan Rivera` for `Eileen Meléndez`. Identity accuracy was 96.9%, and every one
    of those 18 looked like a clean pass in the logs.

    Nothing was mis-paid, because posting was disarmed throughout. Armed, this is the
    gate that decides whose wallet the money lands in.
    """
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Whoever Loaded"), expected_name=None))
    assert st.get("error"), "no expectation must not silently pass"
    assert st.get("found") is not True
    # The read itself still happened and is reported — this is a refusal to VERIFY,
    # not a failure to read, and the hold reason must say which.
    assert "Whoever Loaded" in str(st.get("error")) or "expected" in str(st.get("error"))


def test_nameless_search_blanks_stale_first_name():
    """Regression (2026-07-23 live): a name-less verify MUST still clear the
    First-name field. IWCS ANDs every populated criterion, so a stale value left
    there by a prior lookup (e.g. 'Antonio') returns "No records found" for a
    customer who plainly exists — the intermittent 'landed on search' miss that
    made a batch re-verify sweep resolve 0/25. enter_phone now writes the
    First-name field even with no name to type (blanks it) instead of skipping it.
    """
    form = {**FORM, "First name": (481, 371), "Clear": (498, 608)}
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Whoever Loaded"),
                             expected_name=None, locate_form_fn=fake_locator(form)))
    # What this test is about is the FIELD HANDLING below, which happens in
    # enter_phone — upstream of the identity gate. Since 2026-07-27 a run with no
    # expected_name holds at verify_match (see
    # test_no_expected_name_HOLDS_instead_of_accepting_anyone), so the terminal state
    # is a hold; the blanking behaviour this test guards is unaffected by that.
    assert st.get("found") is not True
    # First-name field was clicked to blank it, and Clear ran first…
    assert form["Clear"] in page.clicks
    assert form["First name"] in page.clicks
    # …but no first name was actually typed — only the phone digits.
    assert [t for t in page.typed if t] == ["5555550199"]


# ─── flow: fail-closed paths ────────────────────────────────────────────────


def test_not_found_stays_on_search():
    page = FakePage(after_submit=SEARCH_T)   # lookup returned nothing
    st = run_flow(base_state(page, FakeReader(name="Sample Customer")))
    assert st["found"] is False
    assert "did not resolve" in st["error"]
    # Mobile search found nothing, so the Home-phone retry also ran (clear
    # mobile → type home → Search). A result row is still never clicked.
    assert FORM["result_row1_open"] not in page.clicks if "result_row1_open" in FORM else True
    assert CAL["result_row1_open"] not in page.clicks
    assert page.clicks[:2] == [FORM["Mobile phone"], FORM["Search"]]
    assert FORM["Home phone"] in page.clicks
    assert st["searched_field"] == "home"


def test_name_mismatch_fails_closed():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Someone Else"),
                             expected_name="Sample Customer"))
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
                             expected_name="Sample Customer"))
    assert st["found"] is False
    assert st["name_read_quality"] == "garbled"
    assert "calibration miss" in st["error"]
    assert "mismatched customer" not in st["error"]


def test_results_open_but_not_details_fails_closed():
    page = FakePage(after_submit=RESULTS_T, after_row_open=RESULTS_T)  # row-open didn't navigate
    st = run_flow(base_state(page, FakeReader(name="Sample Customer", result_count=1)))
    assert st["found"] is False
    assert "did not reach Customer details" in st["error"]


def test_uncalibrated_coords_fail_fast_no_effecting():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Sample Customer"),
                             coords={"quick_search_box": (0, 0), "mobile_phone_field": (0, 0),
                                     "search_button": (0, 0), "result_row1_open": (0, 0)}))
    assert st["found"] is False
    assert "not calibrated" in st["error"]
    assert page.typed == [] and page.clicks == []   # never touched the UI


def test_no_digits_fail_fast():
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Sample Customer"), phone="no-digits-here"))
    assert st["found"] is False
    assert "no digits" in st["error"]
    assert page.typed == []


def test_wrong_start_page_fails_closed():
    page = FakePage(start=DETAILS_T, after_submit=DETAILS_T)  # not on Customer search
    st = run_flow(base_state(page, FakeReader(name="Sample Customer")))
    assert st["found"] is False
    assert "Customer search page" in st["error"]
    assert page.typed == []                          # never typed the phone


# ─── compiled graph smoke (needs langgraph) ─────────────────────────────────


def test_compiled_graph_happy_smoke():
    pytest.importorskip("langgraph")
    graph = S.build_search_graph()
    page = FakePage(after_submit=DETAILS_T)
    out = graph.invoke(base_state(page, FakeReader(name="Sample Customer", balance=8.28)))
    assert out["found"] is True
    assert out["customer"] == "Sample Customer"


# ─── 2026-07-21 incident regressions ────────────────────────────────────────
# The quick 'Account number or username' box matches only account number or
# username. A phone typed there returns "No records found" for customers who
# demonstrably exist (verified live against Test Customer, 5555550100). Combined
# with computeMatch treating a fail-closed lookup as "not enrolled", that wrong
# field auto-REJECTED 19 real customer deposits.

def test_phone_goes_to_the_mobile_field_not_the_quick_box():
    page = FakePage(after_submit=DETAILS_T)
    run_flow(base_state(page, FakeReader(name="Sample Customer")))
    assert FORM.get("quick_search_box") is None and CAL["quick_search_box"] not in page.clicks, \
        "phone lookup must never use the account-number/username quick box"
    assert page.clicks[0] == FORM["Mobile phone"]
    assert page.clicks[1] == FORM["Search"]


def test_unlocatable_form_refuses_rather_than_clicking_blind():
    """When the OCR anchor is not found we cannot know where the fields are. An
    off-target click types into nothing and reads back as 'not found' —
    indistinguishable from a real absence. Refuse instead of guessing."""
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Sample Customer"),
                             locate_form_fn=fake_locator(None)))
    assert st["found"] is False
    assert "could not locate the search form" in st["error"]
    assert page.clicks == []


# ─── Form drift + Home-phone fallback ───────────────────────────────────────

SHIFTED_FORM = {k: (x, y + 89) for k, (x, y) in FORM.items()}


def test_clicks_follow_the_form_when_it_shifts():
    """The form moves ~87px when a result banner renders. Clicks must follow it;
    fixed coords sent a phone number into 'Last name' on 2026-07-21."""
    page = FakePage(after_submit=DETAILS_T, submit_xy=SHIFTED_FORM["Search"])
    run_flow(base_state(page, FakeReader(name="Sample Customer"),
                        locate_form_fn=fake_locator(SHIFTED_FORM)))
    assert page.clicks[0] == SHIFTED_FORM["Mobile phone"]
    assert page.clicks[0] != FORM["Mobile phone"]
    assert FORM["Last name"] not in page.clicks


def test_home_phone_retry_runs_only_after_a_mobile_miss():
    page = FakePage(after_submit=DETAILS_T)      # mobile search lands on details
    st = run_flow(base_state(page, FakeReader(name="Sample Customer")))
    assert st["searched_field"] == "mobile"
    assert FORM["Home phone"] not in page.clicks


def test_home_phone_retry_clears_mobile_first():
    """Both criteria AND together, so a stale mobile value would guarantee zero
    rows even when the home-phone match is real."""
    page = FakePage(after_submit=SEARCH_T)       # mobile finds nothing
    run_flow(base_state(page, FakeReader(name="Sample Customer")))
    i_clear = page.clicks.index(FORM["Mobile phone"], 1)
    i_home = page.clicks.index(FORM["Home phone"])
    assert i_clear < i_home, "must clear the mobile field before typing home"
    assert "Delete" in page.presses


# ─── Resolution gate: determine AND refuse (added 2026-07-22) ────────────────

def test_normalize_layout_fails_closed_on_wrong_resolution(monkeypatch):
    """Search feeds the money gate, so a non-census window must refuse rather
    than read the customer name from the wrong pixels (2026-07-22)."""
    from winin_worker import normalize_window as NW
    monkeypatch.setattr(NW, "normalize", lambda *a, **k: NW.NormalizeResult(
        ok=False, maximized=False, banner_dismissed=False,
        width=931, height=1053, reason="window is 931x1053, expected 1920x1080"))
    out = S.normalize_layout({})   # no reader/locate_form_fn → real-display path
    assert out.get("error")
    assert "census resolution" in out["error"]
    assert out.get("window_normalized") is False


def test_normalize_layout_passes_at_census_resolution(monkeypatch):
    from winin_worker import normalize_window as NW
    monkeypatch.setattr(NW, "normalize", lambda *a, **k: NW.NormalizeResult(
        ok=True, maximized=True, banner_dismissed=False,
        width=1920, height=1080, reason=""))
    out = S.normalize_layout({})
    assert not out.get("error")
    assert out.get("window_normalized") is True


def test_normalize_layout_skips_for_injected_test_state():
    """When a reader/locate_form_fn is injected (unit-test path) there is no real
    display to size, so normalization is skipped without erroring."""
    out = S.normalize_layout({"reader": object()})
    assert not out.get("error")
    assert "window_normalized" not in out


# ─── identity vs. lookup: the name is NEVER a search criterion ──────────────


def test_expected_name_is_never_typed_into_the_search_form():
    """Regression (2026-07-27 live): the email's first name must not narrow the query.

    1c3563a typed it into 'First name' so that phone AND name ANDed to a unique
    customer. IWCS ANDs every populated criterion, so that only ever matches when
    the ATH-Móvil sender name equals the REGISTERED name. Both deposits stuck that
    day were customers who plainly existed:

        email 'Roberto García' → registered robert1422 'Robert Garcia'
        email 'Omar Landor'    → registered yadiel#12  'Yadiel Landor Torres'

    Each returned "No records found" and was held as CUSTOMER NOT RESOLVED; both
    resolve on the phone alone. Identity is proven downstream by verify_match, not
    by narrowing the lookup.
    """
    form = {**FORM, "First name": (481, 371), "Clear": (498, 608)}
    page = FakePage(after_submit=DETAILS_T)
    run_flow(base_state(page, FakeReader(name="Robert Garcia"),
                        expected_name="Roberto García",
                        locate_form_fn=fake_locator(form)))
    # The First-name field is still visited — to BLANK it, so a stale value cannot
    # narrow the query either — but nothing is ever typed there.
    assert form["First name"] in page.clicks
    assert [t for t in page.typed if t] == ["5555550199"], (
        "only the phone digits may be typed; the expected name must never be a criterion")


def test_real_world_pair_resolves_end_to_end():
    """The whole point: 'Roberto García' (email) must resolve to 'Robert Garcia' (IWCS).

    Phone-only lookup finds the record, and the tolerant matcher accepts the
    accent/diminutive difference. Before the fix this deposit sat in needs_review.
    """
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Robert Garcia"),
                             expected_name="Roberto García"))
    assert st["found"] is True
    assert not st.get("error")


def test_read_only_caller_may_proceed_with_no_expected_name():
    """require_expectation=False — the ledger-scrape path.

    Many ATH-Móvil emails carry no customer name at all. The money-path rule
    (nothing to compare → refuse) would block the ledger mirror for those customers
    forever, so their deposits could never reconcile. Reading a balance history moves
    no money and identity there is phone-exact + single result.
    """
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Whoever Loaded"),
                             expected_name=None, require_expectation=False))
    assert st["found"] is True
    assert not st.get("error")


def test_read_only_caller_STILL_refuses_a_present_but_different_name():
    """The relaxation covers ONLY 'no name to compare' — never a positive mismatch.

    A mismatch is indistinguishable from having landed on someone else's screen, and
    that really happens: the agents container drives this same single Citrix display
    outside the cron lock, and on 2026-07-27 a scrape for one phone read a third
    customer's details page mid-run. Refusing on mismatch is what caught it; relaxing
    it would mirror another driver's screen under OUR phone key.
    """
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Yadiel Landor Torres"),
                             expected_name="Omar Landor", require_expectation=False))
    assert st.get("found") is not True
    assert "refusing to operate on a mismatched customer" in st["error"]


def test_money_path_default_is_unchanged_by_the_new_flag():
    """Omitting require_expectation must keep the strict 64d448e behaviour."""
    page = FakePage(after_submit=DETAILS_T)
    st = run_flow(base_state(page, FakeReader(name="Whoever Loaded"), expected_name=None))
    assert st.get("found") is not True
    assert st.get("error")
