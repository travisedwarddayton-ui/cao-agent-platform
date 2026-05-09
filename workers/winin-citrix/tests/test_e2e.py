"""End-to-end test for the vision-driven worker.

Read-only scope: the agent ingests real emails, drives a live Citrix HTML5
session via simulated mouse/keyboard inputs (no hardcoded coordinates or
selectors inside the canvas), reads back the customer name + balance that
IWCS displays, and posts proposals to the CAO ledger.

Write-mode (execute) is intentionally out of scope for this test — the
CitrixClient is configured read_only=True so any call to deposit() raises
WriteOperationDisabled. A future write-mode test will land once the
vision-driven deposit goal is implemented.

This test makes real calls to the Anthropic API. Each email walks the
vision agent through several screenshot → decide → action cycles (~5–15
steps at ~$0.05/step on Opus 4.7). Budget ~$1 per full run; expect
60–180 seconds of wall time depending on how many steps the agent needs.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest
import requests

from winin_worker.config         import Config
from winin_worker.cao_client     import CAOClient, CAOApiError
from winin_worker.citrix_client  import WriteOperationDisabled
from winin_worker.orchestrator   import (
    run_ingest_once, run_execute_once, _new_citrix_client,
)


WORKER_ROOT = Path(__file__).resolve().parent.parent
FIXTURES    = WORKER_ROOT / "tests" / "fixtures" / "emails"


requires_api_key = pytest.mark.skipif(
    not os.environ.get("ANTHROPIC_API_KEY"),
    reason="ANTHROPIC_API_KEY not set — vision-driven E2E requires live Anthropic API access",
)


@pytest.fixture
def scratch_emails(tmp_path: Path) -> Path:
    """Copy the fixture emails into a tmp dir so mark_processed is reversible."""
    dest = tmp_path / "emails"
    dest.mkdir()
    for src in sorted(FIXTURES.glob("*.json")):
        shutil.copy2(src, dest / src.name)
    return dest


def _build_config(
    cao_base_url:    str,
    worker_token:    str,
    storefront_url:  str,
    email_dir:       Path,
) -> Config:
    env = {
        "CAO_BASE_URL":            cao_base_url,
        "WININ_WORKER_TOKEN":      worker_token,
        "STOREFRONT_URL":          storefront_url,
        "STOREFRONT_USERNAME":     "a.moving",
        "STOREFRONT_PASSWORD":     "Agents123!",
        "STOREFRONT_INSECURE":     "true",
        "WININ_EMAIL_SOURCE":      "filesystem",
        "WININ_EMAIL_SOURCE_PATH": str(email_dir),
        "CITRIX_HEADLESS":         "true",
        "WININ_POLL_INTERVAL_SECONDS": "1",
    }
    return Config.from_env(env)


@requires_api_key
def test_vision_driven_ingest(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    scratch_emails: Path,
) -> None:
    """Vision agent ingests 3 emails → 3 proposals posted with correct fields.

    The agent has no hardcoded coordinates for the IWCS canvas. It reads
    the canvas via screenshots and emits clicks/keystrokes to look up each
    customer.
    """
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, scratch_emails)

    stats = run_ingest_once(cfg)
    assert stats.emails_seen    == 3, f"saw {stats.emails_seen} emails"
    assert stats.parse_errors   == 0, f"parse errors: {stats.parse_errors}"
    # Allow occasional vision flakes — the agent may need a retry pass.
    # But the happy path should post all 3 proposals.
    assert stats.proposals_sent == 3, (
        f"posted {stats.proposals_sent}/3 proposals "
        f"(citrix_errors={stats.citrix_errors}, api_errors={stats.api_errors})"
    )

    # Fetch the posted proposals across all statuses — autonomous mode
    # disposes them at submit time, so em-0001/em-0002 land as 'approved'
    # and em-0003 (phone not found) lands as 'rejected'. None remain
    # 'pending'. Query by status to assert this dispatch.
    def _fetch(status: str | None = None) -> dict[str, dict]:
        params = {"limit": 50}
        if status:
            params["status"] = status
        resp = requests.get(
            f"{cao_base_url}/api/winin/deposits",
            params=params,
            headers={"X-Winin-Worker-Token": worker_token},
            timeout=10,
        )
        assert resp.status_code == 200, resp.text
        return {d["_id"]: d for d in resp.json()["deposits"]}

    pending  = _fetch("pending")
    approved = _fetch("approved")
    rejected = _fetch("rejected")
    assert set(pending.keys())  == set(),  "no rows linger in pending under autonomous mode"
    assert set(approved.keys()) == {"winin-em-0001", "winin-em-0002"}, (
        f"expected em-0001 and em-0002 auto-approved; got {sorted(approved)}"
    )
    assert set(rejected.keys()) == {"winin-em-0003"}, (
        f"expected em-0003 auto-rejected (phone not found); got {sorted(rejected)}"
    )

    # Assertions below operate on the union of approved + rejected.
    by_id = {**approved, **rejected}
    assert set(by_id.keys()) == {"winin-em-0001", "winin-em-0002", "winin-em-0003"}

    # ─── Autonomous-mode disposition: audit fields on each row ──────────────
    # Match → approvedBy='auto', approvedAmount=email amount, approvedNote=
    # canonical Reason (D-005). Mismatch → rejectedBy='auto' with reason.
    for pid in ("winin-em-0001", "winin-em-0002"):
        d = approved[pid]
        assert d["status"]         == "approved", f"{pid}: expected status=approved"
        assert d["approvedBy"]     == "auto",     f"{pid}: approvedBy must be 'auto' (no human in loop)"
        assert d["approvedAmount"] == d["extracted"]["amount"], (
            f"{pid}: approvedAmount must mirror extracted.amount — no override path in autonomous mode"
        )
        assert d["approvedNote"]   == d["extracted"]["defaultReason"], (
            f"{pid}: approvedNote must equal extracted.defaultReason verbatim"
        )

    d3_rej = rejected["winin-em-0003"]
    assert d3_rej["status"]      == "rejected"
    assert d3_rej["rejectedBy"]  == "auto"
    assert d3_rej["rejectionReason"], "rejectionReason must be populated for chat-agent inspection"

    # em-0001: known customer
    d1 = by_id["winin-em-0001"]
    assert d1["extracted"]["amount"]        == 130.0
    assert d1["extracted"]["customerName"]  == "Yamil Moreli"
    assert d1["wallet"]["customer"]         == "Yamil Moreli", \
        "vision agent should have read 'Yamil Moreli' from the canvas"
    assert d1["wallet"]["balance"]          == 45.0, \
        "vision agent should have read $45 from the canvas"
    assert d1["match"]["overall"] == "match"

    # D-005: every proposal must carry the canonical Reason on the
    # extracted block. The format is "<source> M/D/YYYY h<MM><am|pm>
    # <nickname>" with the operator nickname defaulting to "Dev"
    # when WININ_OPERATOR_NICKNAME is unset (this test does not set it).
    # Source is "ATH Movil" — the only branch the parser supports today.
    for pid, doc in by_id.items():
        ex = doc["extracted"]
        assert ex.get("source") == "ATH Movil", (
            f"{pid}: expected source='ATH Movil', got {ex.get('source')!r}"
        )
        dr = ex.get("defaultReason")
        assert isinstance(dr, str) and dr, (
            f"{pid}: defaultReason must be a non-empty string; got {dr!r}"
        )
        assert dr.startswith("ATH Movil "), (
            f"{pid}: defaultReason must start with the source label; got {dr!r}"
        )
        assert dr.endswith(" Dev"), (
            f"{pid}: defaultReason must end with the operator nickname 'Dev' "
            f"(WININ_OPERATOR_NICKNAME default); got {dr!r}"
        )

    # em-0002: first-deposit with promo, known customer, zero balance
    d2 = by_id["winin-em-0002"]
    assert d2["extracted"]["isFirstDeposit"] is True
    assert d2["extracted"]["promoCode"]     == "WELCOME250"
    assert d2["wallet"]["customer"]         == "Ana Rivera"
    assert d2["wallet"]["balance"]          == 0.0
    assert d2["match"]["overall"] == "match"

    # em-0003: unknown phone — agent must identify "(not found)" on the canvas
    d3 = by_id["winin-em-0003"]
    assert d3["wallet"]["customer"] is None, (
        "vision agent should have returned customer=None when IWCS shows '(not found)'; "
        f"got {d3['wallet']['customer']!r}"
    )
    assert d3["match"]["overall"] == "mismatch"

    # All 3 emails must have been marked processed — moved to .processed/
    active = list(scratch_emails.glob("*.json"))
    assert len(active) == 0, f"expected 0 active email files, got {len(active)}"
    processed = list((scratch_emails / ".processed").glob("*.json"))
    assert len(processed) == 3


def test_execute_is_disabled_in_read_only(
    mock_storefront: str,
    cao_server: tuple[str, str],
    wipe_winin,
    scratch_emails: Path,
) -> None:
    """Write-mode (deposit) is intentionally disabled in the current rollout.

    This test confirms the safety posture: if a human approves a proposal
    and the executor tries to run the IWCS deposit, the CitrixClient
    refuses via ``WriteOperationDisabled``. The executor catches it and
    records the failure on the ledger rather than crashing.
    """
    cao_base_url, worker_token = cao_server
    cfg = _build_config(cao_base_url, worker_token, mock_storefront, scratch_emails)

    # Seed a row directly in approved state so the executor has something to try.
    # (Bypass ingest to keep this test cheap — no Anthropic calls needed.)
    from datetime import datetime, timezone
    import json
    from pymongo import MongoClient
    mongo = MongoClient(os.environ.get(
        "MONGO_URI",
        "mongodb://cao:REDACTED_NEO4J_PASSWORD@localhost:27018/cao_platform?authSource=admin",
    ))
    now = datetime.now(timezone.utc)
    mongo.get_default_database().get_collection("winin_deposits").insert_one({
        "_id":          "winin-disabled-test",
        "emailId":      "disabled-test",
        "emailFrom":    "x", "emailSubject": "", "receivedAt": now,
        "extracted": {
            "customerName": "Known Customer",
            "phone":        "7875551234", "amount": 10.0,
            "promoCode":    None, "isFirstDeposit": False, "rawMessage": "",
        },
        "wallet":  {"phone": "7875551234", "customer": "Known Customer", "balance": 100.0, "lookedUpAt": now},
        "match":   {"overall": "match", "nameMatch": True, "phoneFound": True, "notes": None},
        "status":  "approved",
        "createdAt": now, "updatedAt": now, "approvedAt": now, "approvedBy": "test",
        "rejectedAt": None, "rejectedBy": None, "rejectionReason": None,
        "execution": None, "evidenceScreenshots": [],
    })
    mongo.close()

    # Execute should not crash — it should record the row as failed with a
    # message indicating writes are disabled.
    stats = run_execute_once(cfg)
    assert stats.approved_seen == 1
    assert stats.executed_failed == 1
    assert stats.executed_success == 0

    # Verify the ledger reflects the failure with the expected error message
    resp = requests.get(
        f"{cao_base_url}/api/winin/deposits/winin-disabled-test",
        headers={"X-Winin-Worker-Token": worker_token},
        timeout=5,
    )
    assert resp.status_code == 200
    doc = resp.json()
    assert doc["status"] == "failed"
    assert doc["execution"]["error"] is not None
    assert "read-only" in doc["execution"]["error"].lower() \
        or "disabled" in doc["execution"]["error"].lower(), \
        f"error should mention read-only/disabled; got: {doc['execution']['error']}"


def test_submit_proposal_validation_errors(cao_server: tuple[str, str], wipe_winin) -> None:
    """Bad payloads come back with 400; bad auth comes back with 401."""
    cao_base_url, worker_token = cao_server
    cao = CAOClient(cao_base_url, worker_token)

    with pytest.raises(CAOApiError) as exc:
        cao.submit_proposal({"emailId": "x"})
    assert exc.value.status == 400

    bad_cao = CAOClient(cao_base_url, "definitely-wrong-token")
    with pytest.raises(CAOApiError) as exc:
        bad_cao.submit_proposal({
            "emailId":      "em-auth-test",
            "emailFrom":    "x@y",
            "emailSubject": "s",
            "receivedAt":   "2026-04-22T00:00:00Z",
            "extracted": {
                "customerName": "Z", "phone": "5555555555", "amount": 10,
                "promoCode": None, "isFirstDeposit": False, "rawMessage": "",
            },
            "wallet": {"phone": "5555555555", "customer": None, "balance": None},
        })
    assert exc.value.status == 401
