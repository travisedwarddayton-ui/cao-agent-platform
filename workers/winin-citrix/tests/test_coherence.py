"""Tests for the email→deposit coherence check.

The strict-zero-variance invariant per
``memory/feedback_cao_strict_zero_accounting.md``: a deposit either
closes or refuses. The check Carlos described (memo 20260318 113605:17,
the manual workflow): the bot reads $X from the email, the bot must
deposit exactly $X into IWCS. Any non-zero variance between the email
amount and the deposited amount is a refusal — books that don't close
become books that don't close.

Equation:  ``deposited_amount - email_amount == 0``

This is a POST-deposit gate. It runs after the vision agent reports a
balance_after, and before the orchestrator records the row as
'executed'. A coherence failure flips the row to 'failed' with the
delta and a clear human-readable reason — the deposit was made (the
money moved), but the audit trail records that it did NOT match the
email and operations needs to reconcile manually.

Cents precision: amounts are USD with 2-decimal precision. Sub-cent
differences (introduced by float arithmetic, not by IWCS) should be
treated as zero so we don't flag rows for $0.000001 floating-point
drift. Anything ≥ $0.01 is a real divergence.
"""
from __future__ import annotations

import pytest

# Module does not exist yet — TDD red.
from winin_worker.coherence import (
    CoherenceResult,
    check_amount_coherence,
)


# ─── Happy path ────────────────────────────────────────────────────────────

def test_exact_match_returns_ok() -> None:
    """The canonical case: $130.00 email, $130.00 deposited. Books close."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=130.00)
    assert isinstance(result, CoherenceResult)
    assert result.ok is True
    assert result.delta == 0.0
    assert result.reason is None


def test_pennies_match_returns_ok() -> None:
    """Cents-level match still closes."""
    result = check_amount_coherence(email_amount=5.38, deposited_amount=5.38)
    assert result.ok is True
    assert result.delta == 0.0


def test_floating_point_drift_below_one_cent_treated_as_zero() -> None:
    """Float arithmetic can introduce sub-cent error (0.1 + 0.2 != 0.3 in
    binary). The check must treat anything < $0.01 as a match — IWCS deals
    in cents, not in float-precision."""
    result = check_amount_coherence(email_amount=0.1 + 0.2, deposited_amount=0.3)
    assert result.ok is True


# ─── Variance refusals ─────────────────────────────────────────────────────

def test_one_cent_short_refuses() -> None:
    """$130.00 email, $129.99 deposited — one cent shortfall. Strict-zero
    refuses; this is the smallest possible real divergence."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=129.99)
    assert result.ok is False
    assert result.delta == pytest.approx(-0.01)
    assert "coherence" in result.reason.lower()
    assert "0.01" in result.reason or "-0.01" in result.reason


def test_one_cent_over_refuses() -> None:
    """Over-credit is just as bad as under-credit. The audit trail's
    job is to enforce equality, not direction-of-error."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=130.01)
    assert result.ok is False
    assert result.delta == pytest.approx(0.01)


def test_dollar_off_refuses() -> None:
    """The classic "vision agent misread '130' as '13'" case."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=13.00)
    assert result.ok is False
    assert result.delta == pytest.approx(-117.00)
    # The reason must include both numbers so the operator can see what
    # diverged at a glance — not just the delta.
    assert "130" in result.reason
    assert "13" in result.reason


def test_order_of_magnitude_off_refuses() -> None:
    """Vision misread case: '$130.00' read as '$1300.00'."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=1300.00)
    assert result.ok is False
    assert result.delta == pytest.approx(1170.00)


# ─── Defensive guards ──────────────────────────────────────────────────────

@pytest.mark.parametrize("bad", [None, "", "130", float("nan"), float("inf"), float("-inf")])
def test_non_finite_email_amount_refuses(bad) -> None:
    """A None / NaN / inf / string email amount cannot satisfy the
    invariant — refuse rather than silently treat as zero."""
    with pytest.raises((TypeError, ValueError)):
        check_amount_coherence(email_amount=bad, deposited_amount=130.00)


@pytest.mark.parametrize("bad", [None, "", "130", float("nan"), float("inf"), float("-inf")])
def test_non_finite_deposited_amount_refuses(bad) -> None:
    """Same defensive guard on the deposit side. A vision agent that
    couldn't read balance_after returns None; the orchestrator must
    treat that as 'cannot verify coherence' = refusal, not pass."""
    with pytest.raises((TypeError, ValueError)):
        check_amount_coherence(email_amount=130.00, deposited_amount=bad)


def test_zero_email_amount_is_a_refusal() -> None:
    """Zero deposit makes no sense — the email parser already rejects
    zero/negative amounts. Defensive: if a zero gets through, refuse."""
    result = check_amount_coherence(email_amount=0.0, deposited_amount=0.0)
    assert result.ok is False
    assert "zero" in result.reason.lower() or "positive" in result.reason.lower()


def test_negative_email_amount_is_a_refusal() -> None:
    """Negative amounts cannot be deposits. Refuse defensively even if
    upstream validation already filters them out — the gate applies
    regardless of how the value got here."""
    result = check_amount_coherence(email_amount=-130.00, deposited_amount=-130.00)
    assert result.ok is False
    assert "positive" in result.reason.lower() or "negative" in result.reason.lower()


# ─── Reason field shape ────────────────────────────────────────────────────

def test_reason_string_includes_both_amounts_for_operator_diagnosis() -> None:
    """The refusal reason must be self-contained — an operator reading
    only the ledger error string should know what diverged. No
    cross-references to other fields."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=125.00)
    assert "130" in result.reason
    assert "125" in result.reason
    # And it should mention the delta amount explicitly so reconciliation
    # is one read.
    assert "5" in result.reason  # the absolute delta


def test_reason_string_is_empty_on_success() -> None:
    """Don't tag successful rows with a reason field — keeps audit logs
    queryable (`reason IS NOT NULL` ↔ failure)."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=130.00)
    assert result.reason is None


# ─── Round-trip example anchored to canonical evidence ────────────────────

def test_canonical_workflow_example_closes() -> None:
    """The 2026-04-22 walkthrough recording showed Yamil Moreira's $130
    deposit. Email said $130; deposit was $130; books closed. Anchor
    test — if this ever fails, the helper has drifted from evidence."""
    result = check_amount_coherence(email_amount=130.00, deposited_amount=130.00)
    assert result.ok is True
    assert result.delta == 0.0
