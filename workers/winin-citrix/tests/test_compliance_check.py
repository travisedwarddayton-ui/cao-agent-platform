"""Tests for the customer-banner compliance reads (G-6).

Frame 020 of the 2026-04-22 walkthrough shows IWCS exposes 20+ fields
on the customer banner. Several are regulatorily significant for a
sportsbook:

  - account_status      Open / Closed / Suspended
  - can_log_on          yes / no
  - excluded_areas      empty / non-empty (self-exclusion)
  - suspension          empty / non-empty
  - failed_clawbacks    "0/0", "1/2", etc. (RS/PM)
  - verification_state  "Done manually" / others
  - language            customer's language preference

`WalletRecord` previously held only customer + balance. We extend it
with these fields and add a pure helper `wallet_compliance_block()`
that returns a refusal reason if any flag fires, or None when clean.
"""
from __future__ import annotations

from winin_worker.citrix_client import (
    WalletRecord,
    wallet_compliance_block,
)


def _wr(**overrides) -> WalletRecord:
    """Build a clean, complete WalletRecord with sensible defaults."""
    base = dict(
        phone="7873476976",
        customer="Yamil Moreira",
        balance=0.75,
        account_status="Open",
        can_log_on=True,
        excluded_areas="",
        suspension="",
        failed_clawbacks="0/0",
        verification_state="Done manually",
        language="USA English",
    )
    base.update(overrides)
    return WalletRecord(**base)


# ─── A clean record passes ─────────────────────────────────────────────────


def test_clean_record_passes_compliance() -> None:
    assert wallet_compliance_block(_wr()) is None


# ─── Account status — must be 'Open' ───────────────────────────────────────


def test_blocks_when_account_closed() -> None:
    reason = wallet_compliance_block(_wr(account_status="Closed"))
    assert reason is not None
    assert "Closed" in reason
    assert "account_status" in reason.lower() or "account status" in reason.lower()


def test_blocks_when_account_suspended() -> None:
    reason = wallet_compliance_block(_wr(account_status="Suspended"))
    assert reason is not None
    assert "Suspended" in reason


def test_treats_unknown_status_as_block() -> None:
    """Conservative posture: unknown / unparsed → refuse."""
    assert wallet_compliance_block(_wr(account_status=None)) is not None
    assert wallet_compliance_block(_wr(account_status=""))   is not None


# ─── Can log on — must be True ─────────────────────────────────────────────


def test_blocks_when_cannot_log_on() -> None:
    reason = wallet_compliance_block(_wr(can_log_on=False))
    assert reason is not None
    assert "log on" in reason.lower() or "log in" in reason.lower()


def test_blocks_when_can_log_on_unknown() -> None:
    assert wallet_compliance_block(_wr(can_log_on=None)) is not None


# ─── Self-exclusion ────────────────────────────────────────────────────────


def test_blocks_when_excluded_areas_non_empty() -> None:
    reason = wallet_compliance_block(_wr(excluded_areas="Sports"))
    assert reason is not None
    assert "exclud" in reason.lower()


def test_blocks_when_active_suspension() -> None:
    reason = wallet_compliance_block(_wr(suspension="Until 2026-12-31"))
    assert reason is not None
    assert "suspension" in reason.lower()


# ─── Failed clawbacks ──────────────────────────────────────────────────────


def test_passes_when_clawbacks_zero() -> None:
    assert wallet_compliance_block(_wr(failed_clawbacks="0/0")) is None


def test_blocks_when_clawbacks_non_zero() -> None:
    """Non-zero failed clawbacks indicate a fraud risk; refuse and let
    Compliance investigate."""
    reason = wallet_compliance_block(_wr(failed_clawbacks="2/3"))
    assert reason is not None
    assert "clawback" in reason.lower()


def test_handles_clawback_unknown_format_as_block() -> None:
    # If we can't parse the format, refuse. Better than silently passing.
    assert wallet_compliance_block(_wr(failed_clawbacks="garbage")) is not None


# ─── Multiple flags — first failure reported ───────────────────────────────


def test_reports_first_failure_when_multiple() -> None:
    reason = wallet_compliance_block(_wr(
        account_status="Closed",
        can_log_on=False,
        excluded_areas="Sports",
    ))
    assert reason is not None
    # Don't pin which one wins, just that we get exactly one reason
    # so the operator gets a clean signal.
    assert isinstance(reason, str)
    assert len(reason) > 0


# ─── WalletRecord shape — backwards-compatibility ──────────────────────────


def test_wallet_record_accepts_minimal_kwargs() -> None:
    """Verify the new fields are kw-only with sensible defaults so
    existing call sites in tests / mocks don't break."""
    wr = WalletRecord(phone="7873476976", customer=None, balance=None)
    assert wr.phone    == "7873476976"
    assert wr.customer is None
    assert wr.balance  is None
    # Defaults: unknown → safe (treated as compliance failure
    # downstream, not silently passing).
    assert wr.account_status   is None
    assert wr.can_log_on       is None
    assert wr.excluded_areas   is None
    assert wr.suspension       is None
    assert wr.failed_clawbacks is None
    assert wr.verification_state is None
    assert wr.language         is None
