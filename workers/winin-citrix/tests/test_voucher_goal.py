"""Unit tests for the issue-voucher goal builder (D-007).

Same testing posture as test_deposit_goal: pure-function tests on
``CitrixClient._build_voucher_goal``. No Citrix, no Anthropic, no
risk of triggering real login / deposit traffic.
"""
from __future__ import annotations

from winin_worker.citrix_client import CitrixClient


def test_goal_includes_voucher_type_dropdown_literal() -> None:
    """The exact IWCS dropdown label must appear verbatim in the goal —
    that's what the agent is matching against in step (4)."""
    voucher_type = "First Time Deposit Match 2026 (FTDM 2026)"
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type=voucher_type,
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert voucher_type in goal


def test_goal_includes_amount_with_two_decimals() -> None:
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.0,
    )
    assert "130.00" in goal


def test_goal_includes_customer_context_invariant() -> None:
    """Customer must remain in context start-to-finish — guards against
    the agent accidentally re-looking-up or switching customers."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "MUST remain" in goal
    assert "'Yamil Moreira'" in goal


def test_goal_critical_safety_clauses_present() -> None:
    """The kill-switch language ('AT MOST ONCE', 'do NOT click unrelated
    button') must be present so a misfired LLM step can't loop."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "AT MOST ONCE" in goal
    assert "Cancel" in goal and "Logout" in goal


def test_goal_describes_voucher_type_not_in_dropdown_failure_path() -> None:
    """If the dropdown literal isn't found, the agent must call done()
    with submitted=false — never pick a similar option."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "not in dropdown" in goal
    assert "do NOT pick a similar one" in goal


def test_goal_leaves_expiry_blank() -> None:
    """IWCS auto-expires per voucher type — the agent must NOT pick a date."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "leave 'Expiry date' blank" in goal


def test_goal_renames_dropdown_and_amount_only_as_modifiable() -> None:
    """Don't let the agent flail at other fields."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "other than Voucher type and Original" in goal
