"""End-to-end integration test: orchestrator FTDM voucher branch.

When an approved row is a first-deposit AND its promo code is in the
catalog, the orchestrator must:
  1. Run deposit() — happy path
  2. Look up the voucher spec from the catalog
  3. Run issue_voucher() with the matching voucher type
  4. Record voucherApplied={code, amount} on the ledger
  5. NOT mark the deposit as failed

When the promo code is NOT in the catalog, the orchestrator must:
  1. Run deposit() — happy path
  2. Skip issue_voucher
  3. Record the deposit as posted (executed)
  4. Surface a [voucher] error message so the operator can spot it

We use the existing mock_storefront fixture + a Mongo seed pattern
(borrowed from test_e2e.py::test_execute_is_disabled_in_read_only)
but stub CitrixClient.deposit and CitrixClient.issue_voucher so the
test doesn't need a real Citrix or Anthropic call.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch, MagicMock

import pytest

from winin_worker.citrix_client import (
    CitrixClient, DepositOutcome, VoucherOutcome,
)
from winin_worker.config import Config
from winin_worker.orchestrator import run_execute_once


def _build_config(cao_base_url: str, worker_token: str, mock_storefront: str, scratch: Path) -> Config:
    return Config.from_env({
        "CAO_BASE_URL":       cao_base_url,
        "WININ_WORKER_TOKEN": worker_token,
        "STOREFRONT_URL":     mock_storefront,
        "STOREFRONT_USERNAME": "bot",
        "STOREFRONT_PASSWORD": "bot",
        "WININ_EMAIL_SOURCE": "filesystem",
        "WININ_EMAIL_SOURCE_PATH": str(scratch),
        "WININ_EXECUTE_ENABLED": "true",
        "WININ_MAX_DEPOSIT_AMOUNT": "5000",
    })


def _seed_approved_row(_id: str, *, is_first: bool, promo_code: str | None) -> None:
    """Insert an approved row directly so we don't need to round-trip
    through the ingest path. Mirrors test_e2e.py's approach."""
    from pymongo import MongoClient
    mongo = MongoClient(os.environ.get(
        "MONGO_URI",
        "mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin",
    ))
    now = datetime.now(timezone.utc)
    mongo.get_default_database().get_collection("winin_deposits").insert_one({
        "_id":          _id,
        "emailId":      f"email-{_id}",
        "emailFrom":    "noreply@athmovil.example",
        "emailSubject": "Recibiste un pago", "receivedAt": now,
        "extracted": {
            "customerName":    "Test Customer",
            "phone":           "7875551234",
            "amount":          130.0,
            "promoCode":       promo_code,
            "isFirstDeposit":  is_first,
            "rawMessage":      "",
        },
        "wallet":  {"phone": "7875551234", "customer": "Test Customer", "balance": 100.0, "lookedUpAt": now},
        "match":   {"overall": "match", "nameMatch": True, "phoneFound": True, "notes": None},
        "status":  "approved",
        "createdAt": now, "updatedAt": now, "approvedAt": now, "approvedBy": "test",
        "approvedAmount": 130.0, "approvedNote": "Test 4/22/2026 8:21am Dev",
        "rejectedAt": None, "rejectedBy": None, "rejectionReason": None,
        "execution": None, "evidenceScreenshots": [],
    })
    mongo.close()


def _read_doc(_id: str) -> dict:
    from pymongo import MongoClient
    mongo = MongoClient(os.environ.get(
        "MONGO_URI",
        "mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin",
    ))
    doc = mongo.get_default_database().get_collection("winin_deposits").find_one({"_id": _id})
    mongo.close()
    return doc


def _happy_deposit() -> DepositOutcome:
    return DepositOutcome(
        phone="7875551234", amount=130.0,
        balance_before=100.0, balance_after=230.0,
        evidence_path=None, error=None,
    )


def _happy_voucher() -> VoucherOutcome:
    return VoucherOutcome(
        phone="7875551234", voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        amount=130.0, submitted=True,
        confirmation_text="Voucher created", error=None, evidence_path=None,
    )


def test_ftdm_branch_issues_voucher_when_promo_in_catalog(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """First-deposit row + FTDM2026 → voucher gets issued."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _id = "winin-ftdm-happy"
    _seed_approved_row(_id, is_first=True, promo_code="FTDM2026")

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=_happy_deposit()) as mock_dep, \
         patch.object(CitrixClient, "issue_voucher", return_value=_happy_voucher()) as mock_vou:
        stats = run_execute_once(cfg)

    assert stats.executed_success == 1, stats
    assert stats.executed_failed == 0, stats
    mock_dep.assert_called_once()
    mock_vou.assert_called_once()

    # ledger doc should record voucherApplied
    doc = _read_doc(_id)
    assert doc["status"] == "executed"
    assert doc["execution"]["voucherApplied"] == {"code": "FTDM2026", "amount": 130.0}
    assert doc["execution"]["error"] is None


def test_ftdm_branch_skipped_when_promo_unknown(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """First-deposit row + UNKNOWN_CODE → deposit posts, voucher skipped,
    error prefixed [voucher] so operator can spot."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _id = "winin-ftdm-unknown"
    _seed_approved_row(_id, is_first=True, promo_code="WELCOME9999")

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=_happy_deposit()) as mock_dep, \
         patch.object(CitrixClient, "issue_voucher") as mock_vou:
        stats = run_execute_once(cfg)

    # Deposit POSTED — that's the primary financial action. Voucher
    # failure is metadata; the row is still 'executed'. Stats and doc
    # MUST agree on this.
    assert stats.executed_success == 1, (
        "deposit posted; orchestrator must count this as success even though "
        "the voucher couldn't be issued — the customer was funded"
    )
    assert stats.executed_failed == 0
    mock_dep.assert_called_once()
    mock_vou.assert_not_called()

    doc = _read_doc(_id)
    assert doc["status"] == "executed", (
        "doc.status must be 'executed' — the customer's deposit landed; "
        "voucher failure is in execution.error with a [voucher] prefix"
    )
    assert doc["execution"]["voucherApplied"] is None
    assert doc["execution"]["error"] is not None
    assert "[voucher]" in doc["execution"]["error"]
    assert "WELCOME9999" in doc["execution"]["error"]


def test_non_first_deposit_skips_voucher_branch_entirely(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Regular deposit (not first) → no voucher logic fires; clean success."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _id = "winin-regular"
    _seed_approved_row(_id, is_first=False, promo_code=None)

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=_happy_deposit()) as mock_dep, \
         patch.object(CitrixClient, "issue_voucher") as mock_vou:
        stats = run_execute_once(cfg)

    assert stats.executed_success == 1
    assert stats.executed_failed == 0
    mock_dep.assert_called_once()
    mock_vou.assert_not_called()

    doc = _read_doc(_id)
    assert doc["status"] == "executed"
    assert doc["execution"]["voucherApplied"] is None
    assert doc["execution"]["error"] is None
