"""Audit-D: orchestrator must call verify_operator_role before
entering execute mode for the first time, when configured.

Contract:
  - WININ_OPERATOR_ROLE_CHECK_PHONE config (optional). When set, the
    orchestrator runs the role check on each `run_execute_once` cycle
    BEFORE looping over approved rows.
  - If the role check fails, refuse to enter execute mode AND mark
    every approved row as failed with a clear error so the operator
    sees the misconfiguration rather than missing rows.
  - When the env var is unset, behave as before (no check) — the
    feature is opt-in for backwards-compat.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

from winin_worker.citrix_client import (
    CitrixClient, DepositOutcome, OperatorRoleCheckResult,
)
from winin_worker.config import Config
from winin_worker.orchestrator import run_execute_once


def _build_config(cao_base_url: str, worker_token: str, mock_storefront: str, scratch: Path,
                  *, role_check_phone: str | None = None) -> Config:
    env = {
        "CAO_BASE_URL":       cao_base_url,
        "WININ_WORKER_TOKEN": worker_token,
        "STOREFRONT_URL":     mock_storefront,
        "STOREFRONT_USERNAME": "bot",
        "STOREFRONT_PASSWORD": "bot",
        "WININ_EMAIL_SOURCE": "filesystem",
        "WININ_EMAIL_SOURCE_PATH": str(scratch),
        "WININ_EXECUTE_ENABLED": "true",
        "WININ_MAX_DEPOSIT_AMOUNT": "5000",
    }
    if role_check_phone:
        env["WININ_OPERATOR_ROLE_CHECK_PHONE"] = role_check_phone
    return Config.from_env(env)


def _seed_approved(_id: str = "winin-role-test") -> None:
    from pymongo import MongoClient
    mongo = MongoClient(os.environ.get(
        "MONGO_URI",
        "mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin",
    ))
    now = datetime.now(timezone.utc)
    mongo.get_default_database().get_collection("winin_deposits").insert_one({
        "_id":          _id,
        "emailId":      f"e-{_id}",
        "emailFrom":    "x", "emailSubject": "", "receivedAt": now,
        "extracted": {
            "customerName":    "Test", "phone": "7875551234", "amount": 10.0,
            "promoCode":       None, "isFirstDeposit": False, "rawMessage": "",
        },
        "wallet": {"phone": "7875551234", "customer": "Test", "balance": 100.0, "lookedUpAt": now},
        "match":  {"overall": "match", "nameMatch": True, "phoneFound": True, "notes": None},
        "status": "approved",
        "createdAt": now, "updatedAt": now, "approvedAt": now, "approvedBy": "test",
        "approvedAmount": 10.0, "approvedNote": None,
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


def test_orchestrator_skips_role_check_when_unconfigured(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """When WININ_OPERATOR_ROLE_CHECK_PHONE is unset, the orchestrator
    must NOT call verify_operator_role at all (backwards-compat)."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved()

    happy = DepositOutcome(phone="7875551234", amount=10.0,
                            balance_before=100.0, balance_after=110.0,
                            evidence_path=None, error=None)

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "verify_operator_role") as mock_role, \
         patch.object(CitrixClient, "deposit", return_value=happy):
        run_execute_once(cfg)

    mock_role.assert_not_called()


def test_orchestrator_calls_role_check_when_configured(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """When configured, the role check fires once per cycle BEFORE the
    deposit loop."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path,
                        role_check_phone="7875559999")
    _seed_approved()

    role_ok = OperatorRoleCheckResult(
        ok=True, adjust_balance_visible=True, manage_vouchers_visible=True,
        notes="probe ok", error=None,
    )
    happy = DepositOutcome(phone="7875551234", amount=10.0,
                            balance_before=100.0, balance_after=110.0,
                            evidence_path=None, error=None)

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "verify_operator_role", return_value=role_ok) as mock_role, \
         patch.object(CitrixClient, "deposit", return_value=happy) as mock_dep:
        stats = run_execute_once(cfg)

    mock_role.assert_called_once_with("7875559999")
    mock_dep.assert_called_once()
    assert stats.executed_success == 1


def test_orchestrator_refuses_when_role_check_fails(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """If the role check returns ok=False, NO deposits run; every approved
    row is marked failed with a clear error so the operator sees the
    misconfiguration."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path,
                        role_check_phone="7875559999")
    _seed_approved("winin-role-fails")

    role_fail = OperatorRoleCheckResult(
        ok=False, adjust_balance_visible=False, manage_vouchers_visible=True,
        notes="Adjust Balance not visible — wrong role", error="role insufficient",
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "verify_operator_role", return_value=role_fail) as mock_role, \
         patch.object(CitrixClient, "deposit") as mock_dep:
        stats = run_execute_once(cfg)

    mock_role.assert_called_once_with("7875559999")
    mock_dep.assert_not_called()
    # All approved rows recorded as failed.
    assert stats.executed_failed >= 1
    assert stats.executed_success == 0

    doc = _read_doc("winin-role-fails")
    assert doc["status"] == "failed"
    err = (doc.get("execution") or {}).get("error") or ""
    assert "operator role" in err.lower() or "role" in err.lower()


# ─── G-4 caching: don't probe every cycle ──────────────────────────────────


def test_role_check_caches_pass_across_cycles(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Once verify_operator_role passes, subsequent cycles must NOT
    call it again — the role doesn't change cycle-over-cycle, and at
    poll_interval_seconds=2 we'd otherwise burn vision tokens every
    2 seconds for no benefit.

    The cache is per-CitrixClient instance; if the supervisor
    constructs a new client (e.g. on Citrix-error reconnect), the
    cache is rebuilt — that's correct."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path,
                        role_check_phone="7875559999")

    role_ok = OperatorRoleCheckResult(
        ok=True, adjust_balance_visible=True, manage_vouchers_visible=True,
        notes="probe ok", error=None,
    )
    happy = DepositOutcome(phone="7875551234", amount=10.0,
                            balance_before=100.0, balance_after=110.0,
                            evidence_path=None, error=None)

    # Cycle 1: seed a row, run.
    _seed_approved("winin-cache-1")
    # We pass an explicit citrix_client so both cycles share the same
    # CitrixClient instance (mirrors how the supervisor reuses the
    # warm session across cycles).
    from winin_worker.citrix_client import CitrixClient
    client = CitrixClient(
        base_url="http://mock.example", username="bot", password="bot",
        read_only=False, headless=True, store_path="/Citrix/StoreWeb",
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "verify_operator_role", return_value=role_ok) as mock_role, \
         patch.object(CitrixClient, "deposit", return_value=happy):
        run_execute_once(cfg, citrix_client=client)
        # Cycle 2: another approved row.
        _seed_approved("winin-cache-2")
        run_execute_once(cfg, citrix_client=client)

    # Critical: role check must have run EXACTLY ONCE despite two cycles.
    assert mock_role.call_count == 1, (
        f"role check should be cached across cycles on the same client; "
        f"called {mock_role.call_count} times"
    )
