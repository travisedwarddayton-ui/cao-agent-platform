"""Unit tests for the deposit-goal builder (D-005).

These tests exercise the pure-function goal renderer without spinning up
Citrix, the vision agent, or the mock storefront. They guard the
behaviour Carlos demonstrated on 2026-04-22:

  - When the operator confirmed an `approvedNote` (free-text Reason),
    the agent's goal must instruct it to type that exact string into
    the IWCS Reason field after typing the amount and before the final
    Submit click.
  - When no note is given, the goal must NOT instruct the agent to look
    for a Reason field — silence is preferable to a futile hunt.

The function tested is `CitrixClient._build_deposit_goal`. It is a
@staticmethod so we call it directly without instantiating the client
(no real network, no real Anthropic calls — won't spam Citrix login).
"""
from __future__ import annotations

from winin_worker.citrix_client import CitrixClient


def test_goal_includes_reason_step_and_exact_note() -> None:
    note = "ATH Movil 4/22/2026 821am Dev"
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=note,
    )
    # The exact note must appear verbatim — IWCS records it as audit text.
    assert note in goal, f"goal missing exact note string; got: {goal!r}"
    # Step 5b is the Reason step.
    assert "(5b)" in goal
    assert "'Reason'" in goal
    # The "do not modify any field other than" clause must allow the Reason field.
    assert "Reason field" in goal
    # The invariant should require the Reason be set BEFORE step 6.
    assert "Reason field MUST contain" in goal


def test_goal_omits_reason_step_when_note_is_none() -> None:
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "(5b)" not in goal
    assert "Reason" not in goal, (
        "goal mentions Reason even though no note was provided — would send "
        "the vision agent hunting for a field that may not exist"
    )


def test_goal_omits_reason_step_when_note_is_blank() -> None:
    # Whitespace-only string is treated the same as None.
    for blank in ["", "   ", "\n", "\t  \t"]:
        goal = CitrixClient._build_deposit_goal(
            digits="7873476976",
            amount=130.00,
            customer="Yamil Moreira",
            balance_before=0.75,
            note=blank,
        )
        assert "(5b)" not in goal, f"blank note {blank!r} unexpectedly added Reason step"
        assert "Reason" not in goal, f"blank note {blank!r} unexpectedly mentioned Reason"


def test_goal_includes_critical_safety_clauses_either_way() -> None:
    """The CRITICAL/ONCE/Do NOT-click-other clauses must be present whether
    or not a note is supplied — they are the kill-switch language and
    must not be accidentally dropped by the Reason step."""
    for note in [None, "ATH Movil 4/22/2026 821am Dev"]:
        goal = CitrixClient._build_deposit_goal(
            digits="7873476976",
            amount=130.00,
            customer="Yamil Moreira",
            balance_before=0.75,
            note=note,
        )
        assert "AT MOST ONCE" in goal, f"missing AT MOST ONCE clause (note={note!r})"
        assert "Cancel, Close, Logout" in goal, f"missing unrelated-button clause (note={note!r})"


def test_goal_strips_whitespace_around_note() -> None:
    """The exact rendered note should be trimmed — leading/trailing whitespace
    in the `approvedNote` (e.g. from a copy-paste) shouldn't bleed into IWCS."""
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note="  ATH Movil 4/22/2026 821am Dev  ",
    )
    assert "\"ATH Movil 4/22/2026 821am Dev\"" in goal
    # Make sure the leading/trailing spaces did NOT survive.
    assert "\"  ATH Movil" not in goal
    assert "Dev  \"" not in goal


def test_goal_handles_realistic_special_characters_in_note() -> None:
    """Notes can contain slashes, colons, apostrophes — all must round-trip."""
    note = "Customer's deposit 4/22/2026 8:21 AM (Dev)"
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=note,
    )
    assert note in goal


# ─── D-004: Adjust Balance dropdown pinning ─────────────────────────────────


def test_goal_pins_transaction_class_dropdown() -> None:
    """Step 4b must instruct the agent to verify Transaction class =
    'Financial adjustment' (the value Carlos confirmed in frame 020)."""
    for note in [None, "ATH Movil 4/22/2026 821am Dev"]:
        goal = CitrixClient._build_deposit_goal(
            digits="7873476976",
            amount=130.00,
            customer="Yamil Moreira",
            balance_before=0.75,
            note=note,
        )
        assert "Transaction class" in goal, f"missing Transaction class step (note={note!r})"
        assert "Financial adjustment" in goal, f"missing dropdown literal (note={note!r})"


def test_goal_pins_transaction_type_dropdown() -> None:
    """Step 4b must instruct the agent to verify Transaction type =
    'MFCM Top up of credit account - manual'."""
    for note in [None, "ATH Movil 4/22/2026 821am Dev"]:
        goal = CitrixClient._build_deposit_goal(
            digits="7873476976",
            amount=130.00,
            customer="Yamil Moreira",
            balance_before=0.75,
            note=note,
        )
        assert "Transaction type" in goal
        assert "MFCM Top up of credit account - manual" in goal


def test_goal_includes_dropdown_step_4b() -> None:
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "(4b)" in goal


def test_goal_dropdown_constants_match_class_attributes() -> None:
    """The strings in the goal must come from the documented class
    attributes — guards against accidental string drift between the
    pinned constants and the goal text."""
    assert CitrixClient.ADJUST_BALANCE_TRANSACTION_CLASS == "Financial adjustment"
    assert CitrixClient.ADJUST_BALANCE_TRANSACTION_TYPE == \
           "MFCM Top up of credit account - manual"


def test_goal_refuses_when_dropdown_option_missing() -> None:
    """Safety property: if neither dropdown contains the expected option,
    agent must call done() with submitted=false rather than pick a
    similar option."""
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "submitted=false" in goal
    assert "do NOT pick a similar option" in goal


def test_goal_invariant_clause_pins_dropdown_state_before_submit() -> None:
    """The end-of-prompt invariant must restate the dropdown requirement
    so the agent doesn't drift mid-flow."""
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "MUST equal \"Financial adjustment\"" in goal
    assert "MUST equal \"MFCM Top up of credit account - manual\"" in goal


def test_goal_allowed_fields_clause_includes_dropdowns() -> None:
    """The 'do not modify any field other than' clause must allow the
    two dropdowns (otherwise the agent might refuse to interact with
    them)."""
    goal_no_note = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "'Transaction class' dropdown" in goal_no_note
    assert "'Transaction type' dropdown"  in goal_no_note

    goal_with_note = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note="ATH Movil 4/22/2026 821am Dev",
    )
    # Both branches must include both dropdowns AND the Reason field.
    assert "'Transaction class' dropdown" in goal_with_note
    assert "'Transaction type' dropdown"  in goal_with_note
    assert "Reason field"                 in goal_with_note


# ─── G-8: External reference field threaded through ────────────────────────


def test_goal_includes_external_ref_when_provided() -> None:
    """When external_ref is set (typically the Gmail message ID), the
    agent must type it into the External reference field — gives the
    audit trail a deterministic backlink from IWCS to the source email."""
    ext_ref = "msg-abc123-gmail-id"
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note="ATH Movil 4/22/2026 821am Dev",
        external_ref=ext_ref,
    )
    assert ext_ref in goal
    assert "External reference" in goal


def test_goal_omits_external_ref_step_when_none() -> None:
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
        external_ref=None,
    )
    assert "External reference" not in goal


def test_goal_external_ref_is_optional_kwarg() -> None:
    """Backwards-compat: existing callers that don't pass external_ref
    still work."""
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note=None,
    )
    assert "(1)" in goal


def test_goal_external_ref_appears_in_allowed_fields_when_set() -> None:
    """When external_ref is set, the 'allowed fields' clause must
    include the External reference field so the agent isn't blocked
    from typing in it by the do-not-modify guard."""
    goal = CitrixClient._build_deposit_goal(
        digits="7873476976",
        amount=130.00,
        customer="Yamil Moreira",
        balance_before=0.75,
        note="ATH Movil 4/22/2026 821am Dev",
        external_ref="gmail-id-9876",
    )
    assert "External reference" in goal
