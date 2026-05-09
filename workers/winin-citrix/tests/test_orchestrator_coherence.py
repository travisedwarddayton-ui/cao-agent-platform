"""Strict-zero coherence gate (orchestrator integration).

The pure-function check_amount_coherence is unit-tested in
tests/test_coherence.py. This file covers the wiring: every successful
deposit must satisfy ``balance_after - balance_before == email.amount``
or the row is recorded as 'failed' with the coherence reason — even if
the vision agent reported success.

Why a second gate after the IWCS-internal delta check inside
deposit():
  - deposit() compares balance delta against the *amount it was asked
    for* (which is approvedAmount, possibly an operator override).
  - The coherence gate compares balance delta against
    ``extracted.amount`` — the email's stated value, the customer's
    intent. Strict-zero applies at this layer.

A coherence failure means the deposit posted (the money moved) but it
does NOT match the email. Operations needs to manually reconcile;
recording as 'failed' surfaces it on the ledger.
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
from winin_worker.config       import Config
from winin_worker.orchestrator import run_execute_once


# ─── helpers ────────────────────────────────────────────────────────────────

def _build_config(cao_base_url: str, worker_token: str, mock_storefront: str, scratch: Path) -> Config:
    return Config.from_env({
        "CAO_BASE_URL":       cao_base_url,
        "WININ_WORKER_TOKEN": worker_token,
        "STOREFRONT_URL":     mock_storefront,
        "STOREFRONT_USERNAME": "bot",
        "STOREFRONT_PASSWORD": "bot",
        "WININ_EMAIL_SOURCE":  "filesystem",
        "WININ_EMAIL_SOURCE_PATH": str(scratch),
        "WININ_EXECUTE_ENABLED":   "true",
        "WININ_MAX_DEPOSIT_AMOUNT": "5000",
    })


def _seed_approved(_id: str, *, email_amount: float, approved_amount: float | None = None) -> None:
    """Seed an approved row. ``email_amount`` is what the parser extracted
    (extracted.amount); ``approved_amount`` is what Carlos approved
    (defaults to email_amount = no override)."""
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
            "customerName":    "Test", "phone": "7875551234", "amount": email_amount,
            "promoCode":       None,    "isFirstDeposit": False, "rawMessage": "",
        },
        "wallet":  {"phone": "7875551234", "customer": "Test", "balance": 100.0, "lookedUpAt": now},
        "match":   {"overall": "match", "nameMatch": True, "phoneFound": True, "notes": None},
        "status":  "approved",
        "createdAt": now, "updatedAt": now, "approvedAt": now, "approvedBy": "test",
        "approvedAmount": approved_amount if approved_amount is not None else email_amount,
        "approvedNote":   None,
        "rejectedAt": None, "rejectedBy": None, "rejectionReason": None,
        "execution":  None, "evidenceScreenshots": [],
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


# ─── tests ──────────────────────────────────────────────────────────────────

def test_coherent_deposit_records_as_executed(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Email says $130, IWCS moves by $130. Books close. Row → executed."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved("winin-coh-ok", email_amount=130.00)

    happy = DepositOutcome(
        phone="7875551234", amount=130.0,
        balance_before=100.0, balance_after=230.0,   # delta == 130
        evidence_path=None, error=None,
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=happy):
        stats = run_execute_once(cfg)

    assert stats.executed_success == 1
    doc = _read_doc("winin-coh-ok")
    assert doc["status"] == "executed"
    assert doc["execution"]["error"] is None


def test_short_credit_fails_coherence_and_records_as_failed(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Email says $130 but IWCS only moved by $129 — strict-zero refuses.
    The deposit() returned 'success' (its internal delta matched the
    amount IT was asked for, e.g. an override), but the email→IWCS
    coherence check fails so the row is flagged."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved("winin-coh-short", email_amount=130.00, approved_amount=129.00)

    short = DepositOutcome(
        phone="7875551234", amount=129.0,
        balance_before=100.0, balance_after=229.0,   # delta == 129, email == 130
        evidence_path=None, error=None,
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=short):
        stats = run_execute_once(cfg)

    assert stats.executed_failed == 1
    assert stats.executed_success == 0
    doc = _read_doc("winin-coh-short")
    assert doc["status"] == "failed"
    err = doc["execution"]["error"] or ""
    assert "coherence" in err.lower(), f"expected coherence reason; got {err!r}"
    assert "130" in err and "129" in err, (
        f"reason should name both amounts for operator diagnosis; got {err!r}"
    )


def test_over_credit_fails_coherence_and_records_as_failed(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Email says $130, IWCS over-credited to $131. Same refusal —
    strict-zero is direction-agnostic."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved("winin-coh-over", email_amount=130.00)

    over = DepositOutcome(
        phone="7875551234", amount=130.0,
        balance_before=100.0, balance_after=231.0,   # delta == 131, email == 130
        evidence_path=None, error=None,
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=over):
        stats = run_execute_once(cfg)

    assert stats.executed_failed == 1
    doc = _read_doc("winin-coh-over")
    assert doc["status"] == "failed"
    assert "coherence" in (doc["execution"]["error"] or "").lower()


def test_deposit_internal_failure_short_circuits_coherence(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """When deposit() itself fails (vision error, IWCS error, etc.) we
    must preserve THAT error on the ledger — not overwrite with a
    coherence message about uninitialized balance values."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved("winin-coh-internal-err", email_amount=130.00)

    internal_fail = DepositOutcome(
        phone="7875551234", amount=130.0,
        balance_before=100.0, balance_after=None,
        evidence_path=None,
        error="vision agent did not submit the form (notes: 'submit button greyed out')",
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=internal_fail):
        stats = run_execute_once(cfg)

    assert stats.executed_failed == 1
    doc = _read_doc("winin-coh-internal-err")
    err = doc["execution"]["error"] or ""
    assert "vision agent did not submit" in err
    # Coherence wasn't the failure cause — its name should NOT be in the error
    # (otherwise we'd be implying coherence was the problem when it wasn't).
    assert "coherence" not in err.lower()


def test_canonical_workflow_amount_closes(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    tmp_path: Path,
) -> None:
    """Anchor: the 2026-04-22 walkthrough's $130 Yamil Moreira deposit
    closes coherence end-to-end through the orchestrator."""
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, tmp_path)
    _seed_approved("winin-coh-canonical", email_amount=130.00)

    canonical = DepositOutcome(
        phone="7875551234", amount=130.0,
        balance_before=45.00, balance_after=175.00,   # the values the recording shows
        evidence_path=None, error=None,
    )

    with patch.object(CitrixClient, "open"), \
         patch.object(CitrixClient, "close"), \
         patch.object(CitrixClient, "login"), \
         patch.object(CitrixClient, "launch_iwcs"), \
         patch.object(CitrixClient, "deposit", return_value=canonical):
        stats = run_execute_once(cfg)

    assert stats.executed_success == 1
    doc = _read_doc("winin-coh-canonical")
    assert doc["status"] == "executed"
    assert doc["execution"]["error"] is None
