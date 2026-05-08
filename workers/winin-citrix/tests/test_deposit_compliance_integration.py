"""Integration test: deposit() must refuse cleanly when verify_customer
returns a WalletRecord that fails compliance.

The unit tests on `wallet_compliance_block` prove the block helper
works. This test proves the helper is actually wired into the deposit
pipeline — that a closed-account / locked-account / self-excluded
WalletRecord causes deposit() to return a refusal DepositOutcome
without ever entering the write phase.

We achieve this by stubbing CitrixClient.verify_customer to return a
crafted WalletRecord, then calling deposit(read_only=False) and
asserting the outcome's error mentions compliance — never reached the
vision agent.
"""
from __future__ import annotations

from unittest.mock import patch

import pytest

from winin_worker.citrix_client import (
    CitrixClient, WalletRecord, DepositOutcome, WriteOperationDisabled,
)


def _client_writeable() -> CitrixClient:
    """A CitrixClient configured for write mode, but no real session.
    The compliance check must short-circuit before any vision call."""
    return CitrixClient(
        base_url="http://mock.example",
        username="bot",
        password="bot",
        read_only=False,
        headless=True,
        store_path="/Citrix/StoreWeb",
    )


def _clean_wallet() -> WalletRecord:
    return WalletRecord(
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


@pytest.mark.parametrize("override,expect_in_error", [
    ({"account_status": "Closed"},                "Closed"),
    ({"account_status": "Suspended"},             "Suspended"),
    ({"can_log_on": False},                       "log on"),
    ({"excluded_areas": "Sports"},                "exclud"),
    ({"suspension": "Until 2026-12-31"},          "suspension"),
    ({"failed_clawbacks": "1/0"},                 "clawback"),
])
def test_deposit_refuses_on_compliance_flag(override: dict, expect_in_error: str) -> None:
    """Each of the seven compliance flags must individually halt the
    deposit before the vision agent runs."""
    bad = _clean_wallet().__class__(**{**_clean_wallet().__dict__, **override})
    client = _client_writeable()
    # Stub verify_customer so we don't need a real Citrix session.
    with patch.object(CitrixClient, "verify_customer", return_value=bad):
        outcome = client.deposit("7873476976", 130.00)
    assert isinstance(outcome, DepositOutcome)
    assert outcome.error is not None
    assert expect_in_error.lower() in outcome.error.lower(), \
        f"refusal reason {outcome.error!r} should mention {expect_in_error!r}"
    # Critical: balance_after must be None — nothing happened in IWCS.
    assert outcome.balance_after is None


def test_deposit_proceeds_past_compliance_for_clean_record() -> None:
    """Negative-control: a clean WalletRecord MUST get past the
    compliance gate. We then short-circuit by raising before the
    vision agent runs — that proves we got past compliance without
    needing a real Citrix session."""
    clean = _clean_wallet()
    client = _client_writeable()
    sentinel = RuntimeError("vision agent would have run here")

    def boom(*a, **kw):
        raise sentinel

    with patch.object(CitrixClient, "verify_customer", return_value=clean), \
         patch.object(CitrixClient, "_ensure_session"), \
         patch.object(CitrixClient, "_reset_iwcs"), \
         patch.object(CitrixClient, "_require_page", side_effect=boom):
        with pytest.raises(RuntimeError, match="vision agent would have run"):
            client.deposit("7873476976", 130.00)


def test_deposit_refuses_on_unknown_compliance_field() -> None:
    """Conservative posture (G-6): an unparsed / None compliance field
    must refuse the deposit. We never silently proceed on missing reads."""
    # Default WalletRecord with all compliance fields = None
    blank = WalletRecord(phone="7873476976", customer="Yamil Moreira", balance=0.75)
    client = _client_writeable()
    with patch.object(CitrixClient, "verify_customer", return_value=blank):
        outcome = client.deposit("7873476976", 130.00)
    assert outcome.error is not None
    assert "compliance" in outcome.error.lower()


def test_deposit_still_blocked_by_read_only_kill_switch_after_compliance() -> None:
    """The kill switch and the compliance gate are independent. read_only=True
    must refuse REGARDLESS of compliance — defence in depth."""
    client = CitrixClient(
        base_url="http://mock.example", username="bot", password="bot",
        read_only=True,  # kill switch ON
        headless=True, store_path="/Citrix/StoreWeb",
    )
    with patch.object(CitrixClient, "verify_customer", return_value=_clean_wallet()):
        with pytest.raises(WriteOperationDisabled):
            client.deposit("7873476976", 130.00)
