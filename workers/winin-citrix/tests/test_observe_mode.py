"""Observe-mode (TEST MODE, no money) guarantees.

An observe_only run must fill the form and pass the pre-commit gate against real
IWCS, then STOP before the irreversible Save click. The graph enforces this
structurally (build_deposit_graph._after_gate routes observe runs to
mark_observed -> END, so click_adjust_account is unreachable), and each money
node also guards defensively. These tests pin the node-level guards — the last
line of defence if the edge is ever mis-wired — so 'fire in test mode' can never
move a cent.
"""
from winin_worker.deposit_subgraph import (
    click_adjust_account,
    check_no_duplicate,
    _mark_observed,
)


def test_click_adjust_account_refuses_under_observe_only():
    """The Save click node MUST refuse when observe_only — even if reached — and
    must NOT dispatch (no submit_dispatched, no coords access)."""
    state = {"observe_only": True, "coords": {}}  # empty coords: a real click would KeyError
    out = click_adjust_account(state)
    assert "refusing" in (out.get("error") or "").lower()
    assert out.get("submit_dispatched") is not True  # never announced an irreversible action


def test_check_no_duplicate_skips_store_under_observe_only():
    """The dup guard must not require the ledger store on a dry run (no post to dedup)."""
    state = {"observe_only": True}  # no _dup_store injected
    out = check_no_duplicate(state)
    assert out.get("error") is None


def test_mark_observed_records_no_money_outcome():
    out = _mark_observed({"observe_only": True})
    assert out.get("observed") is True
    assert out.get("submitted") is not True


def test_live_run_still_reaches_the_click_path():
    """Guard is observe-specific: a normal run is NOT short-circuited by it."""
    # click_adjust_account with observe_only falsy must fall through past the
    # guard (and then KeyError on the empty coords — proving it did NOT early-return).
    import pytest
    with pytest.raises((KeyError, TypeError)):
        click_adjust_account({"observe_only": False, "coords": {}})
