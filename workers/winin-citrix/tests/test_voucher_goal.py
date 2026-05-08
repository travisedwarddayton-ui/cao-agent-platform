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
    assert "other than Voucher type and Original" in goal or \
           "other than Voucher type, Original" in goal


# ─── G-2: voucher Reason field threaded through ────────────────────────────


def test_goal_includes_voucher_reason_step_when_note_provided() -> None:
    """When the caller passes a note, the goal must instruct the agent
    to type that exact string into the voucher form's Reason field
    (frame 024 shows it as a textarea separate from Description)."""
    note = "ATH Movil 4/22/2026 821am Dev"
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
        note=note,
    )
    assert note in goal
    assert "Reason" in goal


def test_goal_omits_voucher_reason_step_when_note_is_none() -> None:
    """No note → no Reason instruction. Don't send the agent hunting."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
        note=None,
    )
    # Voucher form has both Description and Reason. Description is mentioned
    # by name; Reason should NOT be mentioned when no note is set.
    # The "Reason" word should not appear as a field instruction.
    assert "Reason field" not in goal
    assert "type this exact string into" not in goal


def test_goal_voucher_note_is_optional_kwarg() -> None:
    """Backwards-compat: existing callers that don't pass note still work."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    assert "First Time Deposit Match 2026 (FTDM 2026)" in goal


# ─── G-9: voucher Description fallback ─────────────────────────────────────


def test_goal_handles_description_fallback() -> None:
    """If IWCS doesn't auto-populate Description, agent should type it
    rather than leaving it blank."""
    goal = CitrixClient._build_voucher_goal(
        digits="7873476976",
        customer="Yamil Moreira",
        voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        amount=130.00,
    )
    # Goal must mention the typed-Description fallback path.
    assert "if the Description field is blank" in goal.lower() or \
           "if the description is blank" in goal.lower() or \
           "type \"First Time Deposit Match\"" in goal
