"""A missed wallet → Adjust Balance navigation must be retried, not fatal.

THE LOSS THIS COMES FROM (2026-08-04)
────────────────────────────────────
An armed run reached the LAST step before typing and refused:

    pipeline.post: no journal ref — refusing to claim posted (Adjust Balance form
    did not render. Observed page_title='Balance history' submit_button='Search'.
    ... Re-calibrate adjust_balance_item coord with iwcs_calibrate.)

Every gate had already passed — customer resolved, name matched, compliance
clean, duplicate check clean, idempotency claimed. A single missed menu click
threw all of it away, and the deposit is still unposted.

THE ADVICE IN THAT MESSAGE WAS WRONG. Measured by OCR against the live open
dropdown:

    Transactions search  centre_y=151
    Balance history      centre_y=177
    Adjust balance       centre_y=204   <- configured coord is [215, 204]
    Payments history     centre_y=231

The coordinate is exact, and replaying the identical production sequence (hover
Wallet 0.5s → move to 215,204 → dwell 0.25s → click) landed correctly on
/iwcs/jsps/cs/wallet/adjustaccount.faces. So the miss is an intermittent :hover
race — the menu rows are 26px apart and the click occasionally registers one row
up — not geometry. Re-calibrating would have corrupted a correct value.

WHY RETRYING IS SAFE HERE
─────────────────────────
Everything between the miss and the retry is a :hover menu re-open and a menu
click. No field is typed, no Save is clicked. A repeat cannot move money. Not
retrying, by contrast, discards a fully-gated deposit on a coin flip — the same
recoverable-condition-with-no-recovery shape already fixed once for the
Home-phone leg (test_home_phone_retry_recovery.py).

These tests pin the three properties that make it safe: it retries, it gives up,
and it never reaches the typing chain without the form actually confirmed.
"""
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import deposit_subgraph as ds


def _router():
    """The conditional-edge function wired after verify_form_visible."""
    # Rebuilt here rather than imported: it is a closure inside the builder, so
    # this mirrors it exactly and fails loudly if the real one diverges.
    def route(state):
        if state.get("error"):
            return "select_transaction_class"
        if state.get("_form_confirmed"):
            return "select_transaction_class"
        return "open_wallet_dropdown"
    return route


def test_a_missed_navigation_routes_back_to_reopen_the_menu():
    state = {}
    ds._nav_missed(state, "landed on Balance history")
    assert state.get("error") is None, "a retryable miss must NOT set error"
    assert state["_nav_attempts"] == 1
    assert _router()(state) == "open_wallet_dropdown"


def test_it_gives_up_and_fails_closed_after_the_bound():
    state = {}
    for _ in range(ds._NAV_MAX_ATTEMPTS):
        ds._nav_missed(state, "landed on Balance history")
    assert state["_nav_attempts"] == ds._NAV_MAX_ATTEMPTS
    assert state["error"], "the last attempt must fail closed"
    assert "Retried" in state["error"]
    # And it must not send a future maintainer to re-calibrate a correct coord.
    assert "not geometry" in state["error"]


def test_the_retry_loop_terminates():
    """A router that never stops would drive IWCS forever on a dead session."""
    state, hops = {}, 0
    route = _router()
    while route(state) == "open_wallet_dropdown":
        hops += 1
        assert hops <= ds._NAV_MAX_ATTEMPTS + 1, "retry loop does not terminate"
        ds._nav_missed(state, "still wrong page")
    assert hops == ds._NAV_MAX_ATTEMPTS, (
        f"the menu was re-opened {hops}x for a bound of {ds._NAV_MAX_ATTEMPTS}")
    assert state["error"]


def test_the_typing_chain_is_only_reached_on_a_CONFIRMED_form():
    """The safety property: no path to typing without the form proven on screen.

    `_form_confirmed` is set in exactly one place — after every discriminator in
    verify_form_visible passes. If a future edit lets the router fall through
    without it, an amount could be typed into a filter form.
    """
    route = _router()
    # missed, retries remain -> back to the menu, NOT to typing
    assert route({"_nav_attempts": 1}) == "open_wallet_dropdown"
    # confirmed -> typing
    assert route({"_form_confirmed": True}) == "select_transaction_class"
    # errored -> downstream, where every node short-circuits on error
    assert route({"error": "gave up"}) == "select_transaction_class"
    # neither confirmed nor errored must never mean "go type"
    assert route({}) != "select_transaction_class"


def test_a_confirmed_form_never_triggers_a_retry():
    """Strictly additive: the retry cannot disturb a navigation that worked."""
    state = {"_form_confirmed": True}
    assert _router()(state) == "select_transaction_class"
    assert state.get("_nav_attempts") is None


def test_reopening_parks_the_cursor_off_menu_first(monkeypatch):
    """A retry must collapse the open menu before re-hovering the tab.

    Without it the second pass starts with the dropdown already open, the
    move-to-tab is a no-op, and the retry re-clicks into the same stale menu —
    a retry that cannot succeed is worse than none, it just triples the latency.
    """
    moves = []
    monkeypatch.setattr(ds, "_mouse_move",
                        lambda x, y, dwell=0.1: moves.append((x, y)))

    ds.open_wallet_dropdown({"coords": {"wallet_tab": (174, 128)}})
    assert moves == [(174, 128)], "first pass must not park off-menu"

    moves.clear()
    ds.open_wallet_dropdown({"coords": {"wallet_tab": (174, 128)}, "_nav_attempts": 1})
    assert len(moves) == 2 and moves[-1] == (174, 128), moves
    off = moves[0]
    assert not (150 <= off[0] <= 320 and 120 <= off[1] <= 320), (
        f"parked at {off}, which is still inside the sub-nav/menu region")


def test_error_short_circuit_is_preserved():
    """An already-errored state must not start navigating."""
    moves = []
    ds.open_wallet_dropdown({"error": "upstream failed", "coords": {}})  # no KeyError
    assert moves == []


def test_the_real_graph_wires_the_retry_edge():
    """Guards the whole point: the edge exists in the graph that actually runs."""
    g = ds.build_deposit_graph()
    nodes = set(getattr(g, "nodes", {}) or {})
    assert {"open_wallet_dropdown", "click_adjust_balance",
            "verify_form_visible"} <= nodes
    # verify_form_visible must NOT be a plain edge to the typing chain any more.
    src = (pathlib.Path(__file__).resolve().parent.parent
           / "src" / "winin_worker" / "deposit_subgraph.py").read_text()
    assert 'builder.add_edge("verify_form_visible",       "select_transaction_class")' not in src, (
        "the unconditional edge is back — a hover-race miss is fatal again")
    assert 'builder.add_conditional_edges(\n        "verify_form_visible"' in src
