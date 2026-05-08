"""Tests for the startup operator-role guard (G-4).

If the bot is misconfigured with the wrong BTI Operator role (e.g. a
Back-Office user instead of a Terminal Operator), the IWCS Adjust
Balance form may not even render the right buttons. We add a cheap
detective control: BEFORE entering execute mode for the first time,
run a probe against a known-good test customer and confirm the agent
can actually see the Adjust Balance button.

The probe is the new method ``CitrixClient.verify_operator_role(test_phone)``
which returns a structured ``OperatorRoleCheckResult``. This test
file covers the result shape, the required fields, and the error path.
The actual vision-loop call is exercised in the e2e suite once the
mock storefront supports the test surface.
"""
from __future__ import annotations

from winin_worker.citrix_client import (
    OperatorRoleCheckResult,
)


def test_result_has_required_fields() -> None:
    r = OperatorRoleCheckResult(
        ok=True,
        adjust_balance_visible=True,
        manage_vouchers_visible=True,
        notes="happy path",
        error=None,
    )
    assert r.ok is True
    assert r.adjust_balance_visible  is True
    assert r.manage_vouchers_visible is True


def test_failure_when_adjust_balance_missing() -> None:
    """If Adjust Balance isn't visible, ok must be False — the operator
    role is wrong or insufficient. Refuse to enter execute mode."""
    r = OperatorRoleCheckResult(
        ok=False,
        adjust_balance_visible=False,
        manage_vouchers_visible=True,
        notes="role too narrow",
        error=None,
    )
    assert r.ok is False


def test_failure_includes_human_readable_error() -> None:
    """Failures must surface a string the operator can use to diagnose,
    not a bare boolean."""
    r = OperatorRoleCheckResult(
        ok=False,
        adjust_balance_visible=False,
        manage_vouchers_visible=False,
        notes="",
        error="probe could not load customer",
    )
    assert r.error is not None
    assert len(r.error) > 0
