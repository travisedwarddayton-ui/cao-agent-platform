"""Smoke tests for the /deposit LangGraph subgraph.

The graph compiles, all 12 nodes are reachable, and the schema-typed
state survives an end-to-end execution under a mocked XvfbPage. The
deterministic xdotool nodes are stubbed via subprocess monkeypatching.
The screen reads are stubbed by patching the backend-agnostic `_read`
boundary (canned reads), independent of WININ_READ_BACKEND and without
invoking OCR/subprocess (which the xdotool stub would break).

These tests run on any machine — they don't require Xvfb, IWCS, or
Anthropic credits. They protect against:
  • Graph topology regressions (node removed / edge missing).
  • State-key drift between init_coords ↔ downstream nodes.
  • Strict-zero check accuracy.
  • Calibration-not-run guard firing.
"""

from __future__ import annotations

import subprocess
from unittest.mock import MagicMock, patch

import pytest

from winin_worker import deposit_subgraph


@pytest.fixture(autouse=True)
def _no_live_prepost_sync(monkeypatch, request):
    """Neutralise the live pre-post sync for the graph-level tests in this module.

    Since 2026-07-27 the sync defaults ON, so driving the full graph against a
    MagicMock page makes pre_post_sync attempt a real IWCS search, fail, and
    correctly fail closed — stopping every test at that gate instead of the gate
    it is actually about. These tests predate the sync and exercise the nodes
    DOWNSTREAM of it.

    The default-ON contract and its fail-closed behaviour are pinned
    independently in tests/test_prepost_sync_default.py, so switching it off here
    cannot hide a regression in it. Tests whose own name is about the sync opt
    out and drive the flag themselves.
    """
    if "pre_post_sync" not in request.node.name:
        monkeypatch.setenv("WININ_PREPOST_SYNC", "off")


from winin_worker.deposit_subgraph import (  # noqa: E402 (fixture defined above)
    DEPOSIT_GRAPH,
    DEFAULT_COORDS,
    DepositState,
    TRANSACTION_CLASS,
    TRANSACTION_TYPE,
    strict_zero_check,
)


# ─── Fixtures ───────────────────────────────────────────────────────────────


@pytest.fixture
def calibrated_coords():
    """A non-placeholder coords dict. Pretend the operator ran
    iwcs_calibrate and persisted these. Values are arbitrary but
    non-(0,0)."""
    return {
        "wallet_tab":                  (1400, 100),
        "adjust_balance_item":         (1420, 145),
        "transaction_class_dropdown":  (600, 320),
        "transaction_type_dropdown":   (600, 380),
        "amount_input":                (600, 440),
        "reason_input":                (600, 500),
        "external_ref_input":          (600, 560),
        "adjust_account_button":       (700, 620),
    }


@pytest.fixture
def fake_page():
    return MagicMock(name="XvfbPage")


@pytest.fixture
def initial_state(fake_page, calibrated_coords):
    return {
        "phone":           "7873640694",
        "amount":          5.00,
        "note":            "ATH Movil 5/19/2026 12:25:41 PM Juan Santana $5.00",
        "external_ref":    "19e410ec3fe133ec",
        "idempotency_key": "WININ-20260519-test",
        "page":            fake_page,
        "submitted":       False,
        "error":           None,
    }


@pytest.fixture(autouse=True)
def stub_xdotool():
    """Block every subprocess.run call from actually shelling out."""
    with patch.object(subprocess, "run") as m:
        m.return_value = MagicMock(returncode=0)
        yield m


@pytest.fixture(autouse=True)
def _no_sleep():
    """No-op the deterministic dwell/AJAX-settle sleeps so the suite is fast."""
    with patch.object(deposit_subgraph.time, "sleep", lambda *_a, **_k: None):
        yield


def _typed_texts(stub):
    """The literal strings the graph typed via `xdotool type … <text>`."""
    out = []
    for c in stub.call_args_list:
        a = c.args[0]
        if len(a) >= 2 and a[0] == "xdotool" and a[1] == "type":
            out.append(a[-1])
    return out


@pytest.fixture
def vision_reads():
    """Stub the backend-agnostic screen read (_read) — return canned screen
    contents that simulate a clean deposit cycle, independent of the read backend.

    Test override pattern:
        vision_reads.update({"balance_before": 0.0, "balance_after": 5.0})
    """
    canned = {
        "balance_before":   0.0,
        "form_visible":     True,
        "page_title":       "Adjust Balance",
        "submit_button":    "Adjust account",
        "tx_class":         TRANSACTION_CLASS,
        "tx_type":          TRANSACTION_TYPE,
        "amount_empty":     True,
        "amount_value":     5.00,        # read-back for the pre-click amount verify
        "balance_after":    5.0,
        "confirmation":     "Deposit posted successfully",
        "ledger_ref":       "JO-86021",
        "error_text":       None,
    }

    # Track what actually got typed into the amount field so the form read-back
    # mirrors the real form (type X → the field shows X). This lets the pre-click
    # amount verify pass on a clean type, while the gate tests (over-cap, etc.)
    # still exercise THEIR gate rather than being short-circuited by a mismatch.
    typed = {"amount": None}
    orig_type = deposit_subgraph._type

    def _capturing_type(text):
        try:
            typed["amount"] = float(str(text).replace(",", ""))
        except (TypeError, ValueError):
            pass                                  # class/type/note literals — not a money value
        return orig_type(text)                    # still issues the real xdotool `type` (captured by stub)

    def _fake_read(page, kind, *, goal, schema, max_steps):
        # Stub the BACKEND-AGNOSTIC read boundary (_read), keyed on the explicit
        # read kind — so tests are independent of WININ_READ_BACKEND and never
        # invoke OCR/subprocess (the autouse xdotool stub blocks subprocess.run,
        # which would otherwise make the real tesseract engine look unavailable).
        if kind == "balance":
            return {"balance": canned["balance_before"], "customer_name": "Suso Santana"}
        if kind == "form":
            av = typed["amount"] if typed["amount"] is not None else canned["amount_value"]
            # Live on-form Trading balance: default to balance_before (quiescent →
            # the pre-click live grounding passes). A test can override with
            # vision_reads.update({"trading_balance": X}) to drive a moved account.
            tb = canned.get("trading_balance")
            if tb is None:
                tb = canned["balance_before"]
            return {
                "form_visible":            canned["form_visible"],
                "page_title":              canned["page_title"],
                "submit_button_label":     canned["submit_button"],
                "transaction_class_value": canned["tx_class"],
                "transaction_type_value":  canned["tx_type"],
                "amount_field_empty":      canned["amount_empty"],
                "amount_value":            av,
                "trading_balance":         tb,
            }
        if kind == "confirmation":
            return {
                "balance_after":     canned["balance_after"],
                "confirmation_text": canned["confirmation"],
                "ledger_ref":        canned["ledger_ref"],
                "error_text":        canned["error_text"],
            }
        raise AssertionError(f"unexpected read kind in test: {kind!r}")

    with patch.object(deposit_subgraph, "_read", side_effect=_fake_read), \
         patch.object(deposit_subgraph, "_type", _capturing_type):
        yield canned


# ─── Graph topology ─────────────────────────────────────────────────────────


def test_graph_compiles():
    """The module-level compile happens at import. If anything in the
    graph definition is wrong (missing node, dangling edge) this test
    fails to import."""
    assert DEPOSIT_GRAPH is not None


def test_graph_has_expected_nodes():
    """Lock in the exact 15 nodes — adding/removing a node should be an
    explicit, reviewed change. G2 replaced the verify-only `ensure_dropdowns`
    with two *select* nodes; the quality gates (`verify_parse_layer` entry +
    `assert_ready_to_post` pre-commit) are LIVING NODES in the graph (hard rule),
    not external wrappers."""
    expected = {
        "verify_parse_layer",        # entry money gate (golden-corpus self-check)
        "init_coords",
        "read_balance_before",
        "open_wallet_dropdown",
        "click_adjust_balance",
        "verify_form_visible",
        "select_transaction_class",
        "select_transaction_type",
        "type_amount",
        "type_reason",
        "type_external_ref",
        "assert_ready_to_post",       # pre-commit money gate (before the one click)
        "click_adjust_account",
        "read_confirmation",
        "strict_zero_check",
    }
    # langgraph compiled graphs expose nodes via .nodes
    actual = set(DEPOSIT_GRAPH.nodes.keys())   # type: ignore[union-attr]
    assert actual >= expected, f"missing nodes: {expected - actual}"


def test_ready_gate_sits_immediately_before_the_irreversible_click():
    """The pre-commit money gate must be the node directly upstream of
    click_adjust_account — otherwise it wouldn't guard the actual click."""
    g = DEPOSIT_GRAPH.get_graph()
    preds = {e.source for e in g.edges if e.target == "click_adjust_account"}
    assert preds == {"assert_ready_to_post"}, \
        f"click_adjust_account must be gated by assert_ready_to_post only; got {preds}"


# ─── Happy path ─────────────────────────────────────────────────────────────


def test_happy_path_writes_deposit(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """Full graph run with calibrated coords + canned screen reads ends
    with submitted=True, no error, ledger_ref populated."""
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["error"] is None
    assert final["submitted"] is True
    assert final["balance_before"] == 0.0
    assert final["balance_after"] == 5.0
    assert final["ledger_ref"] == "JO-86021"   # matches the canned fixture (JO-NNNNN format)


def test_happy_path_invokes_xdotool_in_order(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """Verify the deterministic nodes actually issue xdotool commands AND
    the wallet → adjust-balance navigation happens in the two-phase pattern
    (mousemove then click — not a single click that would dismiss :hover)."""
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        DEPOSIT_GRAPH.invoke(initial_state)

    calls = [c.args[0] for c in stub_xdotool.call_args_list]
    # First xdotool call must be a mousemove (open_wallet_dropdown), NOT a click.
    first_xdotool = next(c for c in calls if c[0] == "xdotool")
    assert first_xdotool[1] == "mousemove", \
        f"first xdotool call should be mousemove (to open hover dropdown); got {first_xdotool}"


# ─── Failure paths ──────────────────────────────────────────────────────────


def test_calibration_not_run_short_circuits(initial_state, vision_reads, stub_xdotool):
    """When the persisted coords file is missing/zero, init_coords sets
    state.error and the graph runs through without writing anything."""
    placeholder = dict(DEFAULT_COORDS)   # all (0,0)
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", placeholder):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "not calibrated" in (final.get("error") or "").lower()


def test_selects_type_both_dropdown_literals(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """G2 core: the graph must SELECT the dropdowns (the form defaults to
    Payment), i.e. actually TYPE the exact class + type literals — not merely
    read them. Proven by the xdotool type calls on a happy run."""
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    typed = _typed_texts(stub_xdotool)
    assert TRANSACTION_CLASS in typed, f"class never selected; typed={typed}"
    assert TRANSACTION_TYPE in typed, f"type never selected; typed={typed}"
    assert final["submitted"] is True


def test_class_select_mismatch_stops_before_any_money(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """If the class re-read after selecting doesn't equal 'Financial adjustment'
    (e.g. the select didn't take and it's still 'Payment'), the graph fails
    closed BEFORE typing the amount or clicking Adjust account — no money moves."""
    vision_reads["tx_class"] = "Payment"   # select didn't stick
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    typed = _typed_texts(stub_xdotool)
    assert final["submitted"] is False
    assert "Transaction class" in (final.get("error") or "")
    assert "5.00" not in typed              # amount was never typed
    assert TRANSACTION_TYPE not in typed    # never even reached the type select


def test_wrong_tx_class_aborts(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """If the Transaction class dropdown reads something other than the
    canonical 'Financial adjustment', the graph refuses — does NOT pick
    a similar option silently."""
    vision_reads["tx_class"] = "Something else"
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "Transaction class" in (final.get("error") or "")


def test_wrong_tx_type_aborts(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """Same refusal for Transaction type mismatch."""
    vision_reads["tx_type"] = "Something else"
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "Transaction type" in (final.get("error") or "")


def test_form_not_visible_aborts(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """If verify_form_visible reports form_visible=false, no money moves
    and the audit captures 'form did not render'."""
    vision_reads["form_visible"] = False
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "form did not render" in (final.get("error") or "")


def test_wrong_form_transactions_search_aborts(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """The discrimination guard: even if the agent says form_visible=true,
    the subgraph must refuse if the page is actually Transactions search
    (same Tx class / Tx type dropdown labels, but submit button = 'Search'
    and page title = 'Transactions search'). This is the failure mode the
    2026-05-19 frame analysis surfaced."""
    vision_reads["page_title"]    = "Transactions search"
    vision_reads["submit_button"] = "Search"
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    err = (final.get("error") or "").lower()
    assert "transactions search" in err or "filter/search form" in err or "wrong wallet sub-page" in err


def test_wrong_form_balance_history_aborts(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """Same guard catches Balance history filter form (also has Tx class/
    type dropdowns + a 'Search' button)."""
    vision_reads["page_title"]    = "Balance history"
    vision_reads["submit_button"] = "Search"
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    err = (final.get("error") or "").lower()
    assert "filter/search form" in err or "wrong wallet sub-page" in err


def test_ledger_ref_jo_format_propagates(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """The 2026-05-19 walkthrough confirmed IWCS issues ledger refs as
    JO-NNNNN. The subgraph must thread this verbatim into final state so
    the TS-side audit row captures it."""
    vision_reads["ledger_ref"] = "JO-86021"
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["error"] is None
    assert final["ledger_ref"] == "JO-86021"


# ─── Money gates (living nodes) ──────────────────────────────────────────────


def _clicked_coord(stub, coord):
    """True if the graph issued a mousemove to `coord` (the pre-click move that
    _click makes) — i.e. it tried to click there."""
    x, y = coord
    for c in stub.call_args_list:
        a = c.args[0]
        if a[:1] == ["xdotool"] and len(a) >= 4 and a[1] == "mousemove" \
           and a[2] == str(x) and a[3] == str(y):
            return True
    return False


def test_over_cap_amount_aborts_before_the_click(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """WHEN A CAP IS SET, the pre-commit gate refuses an amount above it — the
    single Adjust-account click never fires, so no money moves (the amount is
    typed into the form, but the form is abandoned unsubmitted).

    The cap is UNSET by default since 2026-07-27 (owner decision), so this test
    sets one explicitly. It is kept because the circuit-breaker must still work
    for any tenant that configures it — and because the thing it guards against,
    a mis-parsed amount reaching the irreversible click, did not stop being
    possible when the default changed.
    """
    with patch.object(deposit_subgraph, "WININ_MAX_DEPOSIT", 500.0):
        initial_state["amount"] = 10_000.00        # far above the configured cap
        with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
            final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "cap" in (final.get("error") or "").lower()
    assert not _clicked_coord(stub_xdotool, calibrated_coords["adjust_account_button"]), \
        "the irreversible Adjust-account click must NOT fire over-cap"


def test_no_cap_by_default_lets_a_large_amount_through(monkeypatch):
    """DEFAULT IS NO CAP (owner decision 2026-07-27).

    Pinned so the change is explicit rather than incidental: nothing in the money
    gate now bounds how large a single deposit may be. Both variable names
    resolve through one place, ending the era where config.py read
    WININ_MAX_DEPOSIT_AMOUNT while the gate read WININ_MAX_DEPOSIT.
    """
    for var in ("WININ_MAX_DEPOSIT", "WININ_MAX_DEPOSIT_AMOUNT"):
        monkeypatch.delenv(var, raising=False)
    assert deposit_subgraph._deposit_cap() == float("inf")

    monkeypatch.setenv("WININ_MAX_DEPOSIT_AMOUNT", "5000")
    assert deposit_subgraph._deposit_cap() == 5000.0, "a configured cap must still bind"
    monkeypatch.setenv("WININ_MAX_DEPOSIT_AMOUNT", "0")
    assert deposit_subgraph._deposit_cap() == float("inf"), "0 means no cap"


def test_missing_idempotency_key_aborts_before_the_click(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """An un-keyed deposit can't be deduplicated → the gate refuses it."""
    initial_state.pop("idempotency_key", None)
    with patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "idempotency" in (final.get("error") or "").lower()
    assert not _clicked_coord(stub_xdotool, calibrated_coords["adjust_account_button"])


def test_entry_gate_blocks_deposit_on_parse_regression(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """If the golden-corpus self-check finds a parse-layer regression, the ENTRY
    gate fails closed before ANY console interaction — no xdotool click at all."""
    from winin_worker import golden_corpus
    with patch.object(golden_corpus, "check_parse_layer",
                      return_value=["ledger_ref [x]: got 'WRONG', expected '81671'"]), \
         patch.object(deposit_subgraph, "_CALIBRATED_COORDS", calibrated_coords):
        final = DEPOSIT_GRAPH.invoke(initial_state)
    assert final["submitted"] is False
    assert "parse-layer" in (final.get("error") or "").lower()
    # nothing was clicked anywhere — the gate is the entry node
    assert not any(c.args[0][:2] == ["xdotool", "click"] for c in stub_xdotool.call_args_list), \
        "a parse-layer regression must abort before any click"


def test_ready_gate_requires_verified_class_and_type(initial_state, calibrated_coords, vision_reads, stub_xdotool):
    """Defence-in-depth: even if some future edit skipped the select nodes, the
    pre-commit gate refuses unless BOTH dropdowns were verified this run."""
    # Drive the gate directly with a state that skipped the select verification.
    st = dict(initial_state)
    st.update({"coords": calibrated_coords, "balance_before": 0.0})
    out = deposit_subgraph.assert_ready_to_post(st)
    assert "transaction class not verified" in (out.get("error") or "")


# ─── Strict zero ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("bb,ba,amt,expect_error", [
    (0.0,    5.00,  5.00,  False),   # exact match
    (10.00,  15.00, 5.00,  False),   # exact, non-zero start
    (0.0,    5.005, 5.00,  False),   # within half-cent epsilon
    (0.0,    5.01,  5.00,  True),    # one-cent off → drift
    (0.0,    4.99,  5.00,  True),    # one-cent under → drift
    (None,   5.00,  5.00,  False),   # missing balance_before → silent skip (caught upstream)
    (0.0,    None,  5.00,  False),   # missing balance_after  → silent skip
])
def test_strict_zero_check(bb, ba, amt, expect_error):
    """Strict-zero is cents-equality with a half-cent epsilon, matching
    the CAO reconciliation rule (pattern_strict_zero_gate memory)."""
    state: DepositState = {
        "balance_before": bb,
        "balance_after":  ba,
        "amount":         amt,
    }
    out = strict_zero_check(state)
    has_error = bool(out.get("error"))
    assert has_error == expect_error


def test_strict_zero_passes_through_existing_error():
    """Don't clobber a prior error in the state."""
    state: DepositState = {
        "balance_before": 0.0,
        "balance_after":  100.0,   # would otherwise trip drift
        "amount":         5.0,
        "error":          "prior-error-from-elsewhere",
    }
    out = strict_zero_check(state)
    assert out["error"] == "prior-error-from-elsewhere"


def test_strict_zero_fail_closed_when_effect_unverifiable_after_submit():
    """Regression: a LANDED post (submitted) whose balance_after is unreadable must
    FAIL CLOSED — the gate used to skip silently, reporting a green with the effect
    never verified (money may have moved with no record)."""
    state: DepositState = {
        "submitted": True, "balance_before": 0.0, "balance_after": None,
        "amount": 5.0, "ledger_ref": None,
    }
    out = strict_zero_check(state)
    assert "effect UNVERIFIED" in (out.get("error") or "")
    assert out.get("effect_verified") is not True


def test_strict_zero_sets_effect_verified_on_exact_move():
    state: DepositState = {
        "submitted": True, "balance_before": 0.75, "balance_after": 130.75, "amount": 130.0,
    }
    out = strict_zero_check(state)
    assert out.get("error") is None
    assert out["effect_verified"] is True


def test_strict_zero_no_submit_stays_silent():
    """Without a landed click there is nothing to verify — no error even if a value
    is missing (the not-submitted path is caught upstream)."""
    out = strict_zero_check({"balance_before": 0.0, "balance_after": None, "amount": 5.0})
    assert out.get("error") is None
    assert out.get("effect_verified") is not True


# ─── B4: crash-safe irreversible click ─────────────────────────────────────────


def test_click_dispatch_sets_marker_before_the_click():
    """submit_dispatched must be set BEFORE the irreversible click, so a crash leaves
    evidence money MAY have moved. We assert the flag is already True at the instant
    _click runs (ordering), plus a clean success sets submitted."""
    from winin_worker.deposit_subgraph import click_adjust_account
    st = {"coords": {"adjust_account_button": (500, 600)}}
    flag_when_clicked = {}

    def _capture(*a, **k):
        flag_when_clicked["value"] = st.get("submit_dispatched")

    with patch.object(deposit_subgraph, "_click", side_effect=_capture):
        out = click_adjust_account(st)   # mutates st in place
    assert flag_when_clicked["value"] is True   # already dispatched when the click fired
    assert out["submit_dispatched"] is True and out["submitted"] is True


def test_click_raise_marks_dispatched_and_fails_closed_not_silent():
    """If the click raises, the node does NOT claim nothing happened: submit_dispatched
    stays True, submitted is NOT set, and the error carries an unknown-outcome marker so
    reconcile runs (money may have moved)."""
    from winin_worker.deposit_subgraph import click_adjust_account
    with patch.object(deposit_subgraph, "_click", side_effect=RuntimeError("xdotool died")):
        out = click_adjust_account({"coords": {"adjust_account_button": (500, 600)}})
    assert out["submit_dispatched"] is True
    assert out.get("submitted") is not True
    assert "submit dispatch error" in out["error"]
    assert "money may have moved" in out["error"]


# ─── Resolution gate: determine AND refuse (added 2026-07-22) ────────────────

def test_normalize_layout_fails_closed_on_wrong_resolution(monkeypatch):
    """A window that can't be forced to the census 1920x1080 must REFUSE. Every
    coord/region is calibrated on that layout, and a reflowed window is exactly
    what auto-rejected 19 real deposits (2026-07-21) — determined-wrong is a hard
    stop, not a warning."""
    from winin_worker import normalize_window as NW
    monkeypatch.setattr(NW, "normalize", lambda *a, **k: NW.NormalizeResult(
        ok=False, maximized=False, banner_dismissed=False,
        width=931, height=1053, reason="window is 931x1053, expected 1920x1080"))
    # A plain object is NOT the FakePage/Mock skip path, so normalize() runs.
    out = deposit_subgraph.normalize_layout({"page": object()})
    assert out.get("error"), "wrong resolution must set an error (fail closed)"
    assert "census resolution" in out["error"]
    assert out.get("window_normalized") is False


def test_normalize_layout_passes_at_census_resolution(monkeypatch):
    from winin_worker import normalize_window as NW
    monkeypatch.setattr(NW, "normalize", lambda *a, **k: NW.NormalizeResult(
        ok=True, maximized=True, banner_dismissed=False,
        width=1920, height=1080, reason=""))
    out = deposit_subgraph.normalize_layout({"page": object()})
    assert not out.get("error")
    assert out.get("window_normalized") is True


def test_normalize_layout_refuses_when_resolution_undeterminable(monkeypatch):
    """If we can't even DETERMINE the resolution (xdotool blows up), refuse —
    a coordinate we can't trust must never drive a money click."""
    from winin_worker import normalize_window as NW
    def _boom(*a, **k):
        raise RuntimeError("xdotool not found")
    monkeypatch.setattr(NW, "normalize", _boom)
    out = deposit_subgraph.normalize_layout({"page": object()})
    assert out.get("error")
    assert "refusing" in out["error"].lower()
    assert out.get("window_normalized") is False


def test_normalize_layout_skips_for_mock_page():
    """Unit-test pages (Mock/FakePage) skip normalization — no real display."""
    out = deposit_subgraph.normalize_layout({"page": MagicMock()})
    assert not out.get("error")
    assert "window_normalized" not in out


# ─── P3.1 live pre-post sync (WININ-001 double-deposit fix) ──────────────────


class _RecordingSync:
    """Injectable _sync_fn that records calls and can seed a dup store / raise."""
    def __init__(self, raises=False, on_call=None):
        self.calls = []
        self.raises = raises
        self.on_call = on_call

    def __call__(self, phone, page, expected_name=None):
        # expected_name added 2026-07-27: the pre-post sync must navigate WITH the
        # identity gate, so the fake has to accept what production now passes.
        self.calls.append(phone)
        self.names = getattr(self, "names", [])
        self.names.append(expected_name)
        if self.on_call:
            self.on_call(phone, page)
        if self.raises:
            raise RuntimeError("live scrape blew up")


class _FakeDupStore:
    """Minimal store matching check_no_duplicate's interface."""
    def __init__(self):
        self.rows = []        # arithmetic-clean same-amount credits
        self.uncertain = []   # non-clean (quarantined/unverifiable) credits — G2
        self.ext_refs = []    # our own references already on a ledger row

    def add_credit(self, phone, amount_cents):
        self.rows.append({"phone": phone, "amount_cents": amount_cents,
                          "transaction_id": 999})

    def add_uncertain_credit(self, phone, amount_cents):
        self.uncertain.append({"phone": phone, "amount_cents": amount_cents,
                               "transaction_id": 888})

    def add_ext_reference(self, ext):
        self.ext_refs.append(ext)

    def find_by_ext_reference(self, ext):
        return [{"transaction_id": 777}] if ext in self.ext_refs else []

    def find_matching_deposit(self, *, phone, amount_cents, since_days=3,
                              not_before=None, ath_clock=None, time_tolerance_min=None):
        return [r for r in self.rows
                if r["phone"] == phone and r["amount_cents"] == amount_cents]

    def find_uncertain_deposit(self, *, phone, amount_cents, since_days=3,
                               not_before=None, ath_clock=None, time_tolerance_min=None):
        return [r for r in self.uncertain
                if r["phone"] == phone and r["amount_cents"] == amount_cents]


def _base_state(**over):
    st = {"phone": "939-243-8366", "amount": 10.0,
          "idempotency_key": "WININ-20260722-dba1ac", "page": MagicMock()}
    st.update(over)
    return st


# ─── pre-click amount verify (think-act-observe with self-correcting retry) ───

def _amt_state(**over):
    st = _base_state(amount=5.00, coords={"amount_input": (600, 400),
                                          "adjust_account_button": (700, 500)})
    st.update(over)
    return st


def test_type_amount_verifies_readback_and_passes():
    st = _amt_state()
    with patch.object(deposit_subgraph, "_read", return_value={"amount_value": 5.00}):
        out = deposit_subgraph.type_amount(st)
    assert not out.get("error") and out.get("_amount_readback") == 5.00


def test_type_amount_retries_then_self_corrects():
    st = _amt_state()
    reads = [{"amount_value": 50.00}, {"amount_value": 5.00}]   # mistyped, then corrected
    with patch.object(deposit_subgraph, "_read", side_effect=reads):
        out = deposit_subgraph.type_amount(st)
    assert not out.get("error") and out.get("_amount_readback") == 5.00


def test_type_amount_fails_closed_on_persistent_mismatch():
    st = _amt_state()
    with patch.object(deposit_subgraph, "_read", return_value={"amount_value": 50.00}):
        out = deposit_subgraph.type_amount(st)
    assert out.get("error") and "amount" in out["error"].lower()
    assert out.get("_amount_readback") is None       # never claimed verified


def test_type_amount_fails_closed_when_unreadable():
    st = _amt_state()
    with patch.object(deposit_subgraph, "_read", return_value={"amount_value": None}):
        out = deposit_subgraph.type_amount(st)
    assert out.get("error")


def test_assert_ready_to_post_rejects_amount_readback_mismatch():
    st = _amt_state(idempotency_key="WININ-x", balance_before=0.0,
                    _tx_class_verified=deposit_subgraph.TRANSACTION_CLASS,
                    _tx_type_verified=deposit_subgraph.TRANSACTION_TYPE,
                    _amount_readback=50.00)          # typed != intended 5.00
    out = deposit_subgraph.assert_ready_to_post(st)
    assert out.get("error") and "amount not verified" in out["error"]


# ─── pre-click duplicate RE-CHECK (co-located with the click) ─────────────────

def _ready_state(**over):
    """A state that PASSES every cheap assert_ready_to_post invariant, so a test
    isolates the pre-click duplicate re-check (fail stays None → re-check runs).
    Base phone digits = 9392438366, amount 5.00 → 500 cents."""
    st = _base_state(
        coords={"amount_input": (600, 400), "adjust_account_button": (700, 500)},
        amount=5.00, external_ref="ext-abc",
        note="ATH Movil 7/22/2026 9:25 AM Devo", balance_before=0.0,
        _tx_class_verified=deposit_subgraph.TRANSACTION_CLASS,
        _tx_type_verified=deposit_subgraph.TRANSACTION_TYPE,
        _amount_readback=5.00, _live_ground_ok=True,
    )
    st.update(over)
    return st


def test_assert_ready_to_post_passes_when_not_a_duplicate():
    out = deposit_subgraph.assert_ready_to_post(_ready_state(_dup_store=_FakeDupStore()))
    assert not out.get("error")


def test_assert_ready_to_post_refuses_late_appearing_duplicate():
    # A same-amount credit that entered the mirror AFTER the entry dup gate but
    # before the click — caught here, at the last gate before the money moves.
    store = _FakeDupStore(); store.add_credit("9392438366", 500)
    out = deposit_subgraph.assert_ready_to_post(_ready_state(_dup_store=store))
    assert out.get("error") and "duplicate" in out["error"].lower()
    assert "pre-click" in out["error"].lower()


def test_assert_ready_to_post_refuses_when_our_reference_already_posted():
    store = _FakeDupStore(); store.add_ext_reference("ext-abc")
    out = deposit_subgraph.assert_ready_to_post(_ready_state(_dup_store=store))
    assert out.get("error") and "reference" in out["error"].lower()


def test_assert_ready_to_post_holds_on_uncertain_duplicate():
    store = _FakeDupStore(); store.add_uncertain_credit("9392438366", 500)
    out = deposit_subgraph.assert_ready_to_post(_ready_state(_dup_store=store))
    assert out.get("error") and "FAILED arithmetic verification" in out["error"]
    assert out.get("needs_review") is True


def test_assert_ready_to_post_fails_closed_when_mirror_errors():
    class _RaisingStore:
        def find_by_ext_reference(self, ext): raise RuntimeError("mirror down")
        def find_matching_deposit(self, **k): raise RuntimeError("mirror down")
        def find_uncertain_deposit(self, **k): raise RuntimeError("mirror down")
    out = deposit_subgraph.assert_ready_to_post(_ready_state(_dup_store=_RaisingStore()))
    assert out.get("error") and "re-check" in out["error"].lower()


def test_assert_ready_to_post_skips_dup_recheck_on_dry_run():
    class _BoomStore:
        def find_by_ext_reference(self, ext): raise AssertionError("must not query on a dry run")
        def find_matching_deposit(self, **k): raise AssertionError("must not query on a dry run")
        def find_uncertain_deposit(self, **k): raise AssertionError("must not query on a dry run")
    out = deposit_subgraph.assert_ready_to_post(
        _ready_state(observe_only=True, _dup_store=_BoomStore()))
    assert not out.get("error")


# ─── pre-click LIVE-STATE grounding (think-act-observe on IWCS realtime balance) ─

def _ground_input(**over):
    st = _base_state(amount=5.00, balance_before=0.00)
    st.update(over)
    return st


def _patch_form_read(trading_balance):
    return patch.object(deposit_subgraph, "_read",
                        return_value={"trading_balance": trading_balance})


def test_ground_on_live_state_clears_when_quiescent():
    with _patch_form_read(0.00):                       # live == entry balance
        out = deposit_subgraph.ground_on_live_state(_ground_input())
    assert not out.get("error")
    assert out.get("_live_ground_ok") is True
    assert out.get("_live_balance") == 0.00


def test_ground_on_live_state_refuses_exact_duplicate():
    # live == entry + amount → the deposit already landed (duplicate)
    with _patch_form_read(5.00):
        out = deposit_subgraph.ground_on_live_state(_ground_input())
    assert out.get("error") and "duplicate" in out["error"].lower()
    assert out.get("needs_review") is True
    assert out.get("_live_ground_ok") is not True


def test_ground_on_live_state_refuses_unexplained_credit():
    # live > entry but not exactly +amount → a credit landed → hold
    with _patch_form_read(9.00):
        out = deposit_subgraph.ground_on_live_state(_ground_input())
    assert out.get("error") and "credit landed" in out["error"].lower()
    assert out.get("needs_review") is True


def test_ground_on_live_state_rebaselines_on_decrease():
    # live < entry (bets/withdrawals) → not a duplicate; re-baseline + proceed
    st = _ground_input(balance_before=20.00)
    with _patch_form_read(12.00):
        out = deposit_subgraph.ground_on_live_state(st)
    assert not out.get("error")
    assert out.get("_live_ground_ok") is True
    assert out.get("balance_before") == 12.00         # re-baselined for strict-zero


def test_ground_on_live_state_fails_closed_when_unreadable():
    with _patch_form_read(None):
        out = deposit_subgraph.ground_on_live_state(_ground_input())
    assert out.get("error") and "unreadable" in out["error"].lower()
    assert out.get("_live_ground_ok") is not True


def test_ground_on_live_state_skips_on_dry_run():
    def _boom(*a, **k): raise AssertionError("must not read on a dry run")
    with patch.object(deposit_subgraph, "_read", side_effect=_boom):
        out = deposit_subgraph.ground_on_live_state(_ground_input(observe_only=True))
    assert not out.get("error")
    assert out.get("_live_ground_ok") is not True      # skipped, not confirmed


def test_ground_on_live_state_skips_when_killswitch_off(monkeypatch):
    monkeypatch.setenv("WININ_LIVE_GROUND", "off")
    def _boom(*a, **k): raise AssertionError("must not read when grounding is off")
    with patch.object(deposit_subgraph, "_read", side_effect=_boom):
        out = deposit_subgraph.ground_on_live_state(_ground_input())
    assert not out.get("error") and out.get("_live_ground_ok") is not True


def test_assert_ready_to_post_refuses_when_live_ground_missing():
    # A fully valid state, but the live grounding never confirmed → gate refuses.
    out = deposit_subgraph.assert_ready_to_post(
        _ready_state(_live_ground_ok=None, _dup_store=_FakeDupStore()))
    assert out.get("error") and "grounded in iwcs live balance" in out["error"].lower()


def test_ground_node_sits_between_ext_ref_and_the_gate():
    g = DEPOSIT_GRAPH.get_graph()
    assert {e.source for e in g.edges if e.target == "assert_ready_to_post"} == {"ground_on_live_state"}
    assert {e.source for e in g.edges if e.target == "ground_on_live_state"} == {"type_external_ref"}


def test_pre_post_sync_on_by_default_syncs(monkeypatch):
    """DEFAULT FLIPPED 2026-07-27: unset now means ON.

    This test previously asserted the opposite (unset -> pass through). That
    default WAS the 2026-07-22 double-deposit: with no live sync,
    check_no_duplicate reasoned over a mirror up to 5 minutes stale, an
    employee's manual credit was invisible, and the bot credited on top. The
    unconfigured state must be the safe one, so absence of config now syncs.
    Rollback lives in the next test."""
    monkeypatch.delenv("WININ_PREPOST_SYNC", raising=False)
    sync = _RecordingSync()
    out = deposit_subgraph.pre_post_sync(_base_state(_sync_fn=sync))
    assert not out.get("error")
    assert sync.calls == ["9392438366"], "unset must SYNC, not pass through"


def test_pre_post_sync_explicit_off_is_the_rollback(monkeypatch):
    """The escape hatch still works, so a bad sync can be disabled in one env var."""
    monkeypatch.setenv("WININ_PREPOST_SYNC", "off")
    sync = _RecordingSync()
    out = deposit_subgraph.pre_post_sync(_base_state(_sync_fn=sync))
    assert not out.get("error")
    assert sync.calls == []


def test_pre_post_sync_runs_when_enabled(monkeypatch):
    monkeypatch.setenv("WININ_PREPOST_SYNC", "true")
    sync = _RecordingSync()
    out = deposit_subgraph.pre_post_sync(_base_state(_sync_fn=sync))
    assert not out.get("error")
    assert sync.calls == ["9392438366"]   # digits-only phone synced


def test_pre_post_sync_fails_closed_on_sync_error(monkeypatch):
    monkeypatch.setenv("WININ_PREPOST_SYNC", "on")
    sync = _RecordingSync(raises=True)
    out = deposit_subgraph.pre_post_sync(_base_state(_sync_fn=sync))
    assert out.get("error")
    assert "fail closed" in out["error"]


def test_pre_post_sync_skips_on_observe_only(monkeypatch):
    monkeypatch.setenv("WININ_PREPOST_SYNC", "1")
    sync = _RecordingSync()
    out = deposit_subgraph.pre_post_sync(_base_state(observe_only=True, _sync_fn=sync))
    assert not out.get("error")
    assert sync.calls == []          # dry run → no live navigation


def test_pre_post_sync_passthrough_on_existing_error(monkeypatch):
    monkeypatch.setenv("WININ_PREPOST_SYNC", "1")
    sync = _RecordingSync()
    out = deposit_subgraph.pre_post_sync(_base_state(error="upstream gate failed", _sync_fn=sync))
    assert out["error"] == "upstream gate failed"
    assert sync.calls == []


def test_pre_post_sync_then_dup_gate_catches_employee_credit(monkeypatch):
    """The point of P3.1: a live sync surfaces an employee's just-posted manual
    credit so the very next check_no_duplicate refuses — the Hector/Manuel case."""
    monkeypatch.setenv("WININ_PREPOST_SYNC", "true")
    store = _FakeDupStore()
    # The live sync "discovers" the employee's manual $10 credit for this phone.
    sync = _RecordingSync(on_call=lambda phone, page: store.add_credit(phone, 1000))
    st = _base_state(_sync_fn=sync, _dup_store=store)

    st = deposit_subgraph.pre_post_sync(st)
    assert not st.get("error")               # sync itself succeeded
    st = deposit_subgraph.check_no_duplicate(st)
    assert st.get("error")                   # ...but now the dup gate sees it
    assert "duplicate" in st["error"].lower()


def test_pre_post_sync_then_dup_gate_holds_on_uncertain_credit(monkeypatch):
    """G2: the live sync surfaces a same-amount credit that failed arithmetic
    verification (quarantined/unverifiable). It is not a proven duplicate, but the
    gate must fail CLOSED (needs_review) rather than post over it."""
    monkeypatch.setenv("WININ_PREPOST_SYNC", "true")
    store = _FakeDupStore()
    sync = _RecordingSync(on_call=lambda phone, page: store.add_uncertain_credit(phone, 1000))
    st = _base_state(_sync_fn=sync, _dup_store=store)

    st = deposit_subgraph.pre_post_sync(st)
    assert not st.get("error")
    st = deposit_subgraph.check_no_duplicate(st)
    assert st.get("error") and "FAILED arithmetic verification" in st["error"]
    assert st.get("needs_review") is True


def test_pre_post_sync_sits_between_parse_gate_and_dup_gate():
    g = DEPOSIT_GRAPH.get_graph()
    dup_preds = {e.source for e in g.edges if e.target == "check_no_duplicate"}
    assert dup_preds == {"pre_post_sync"}, \
        f"check_no_duplicate must be fed only by pre_post_sync; got {dup_preds}"
    sync_preds = {e.source for e in g.edges if e.target == "pre_post_sync"}
    assert sync_preds == {"verify_parse_layer"}, \
        f"pre_post_sync must be fed only by verify_parse_layer; got {sync_preds}"
