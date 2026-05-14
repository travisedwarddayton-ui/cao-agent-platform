"""Tests for the FastAPI sidecar (http_server.py).

Uses FastAPI's TestClient — no real Citrix session is spawned. The
CitrixClient is replaced with a stub in `_get_client`, so the request
plumbing is tested without Playwright.

Covered:
  * Bearer-token auth (missing, wrong, fail-closed when unconfigured)
  * /healthz shape + fields
  * /verify returns the WalletRecord + computed complianceBlock
  * /deposit honors WININ_EXECUTE_ENABLED kill switch
  * /deposit surfaces semantic failures via error field (HTTP 200)
  * /voucher honors kill switch
  * /role-check returns the OperatorRoleCheckResult
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Optional
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

# The http_server module imports CitrixClient + Config at import time, so
# we must set the minimum env BEFORE importing.
os.environ.setdefault("STOREFRONT_URL",      "http://localhost:5858")
os.environ.setdefault("STOREFRONT_USERNAME", "test_user")
os.environ.setdefault("STOREFRONT_PASSWORD", "test_pass")
os.environ.setdefault("WININ_SIDECAR_TOKEN", "test-token-abc")
os.environ.setdefault("CITRIX_HEADLESS",     "true")

# Import after env setup.
from winin_worker import http_server   # noqa: E402
from winin_worker.citrix_client import (
    WalletRecord, DepositOutcome, VoucherOutcome, OperatorRoleCheckResult,
)


class _StubCitrixClient:
    """Stands in for the real CitrixClient. Records calls; never opens
    a browser, never hits a network. Each test substitutes its own
    behavior via attribute assignment."""

    def __init__(self) -> None:
        self.screenshots_dir: Optional[Path] = None
        self._verify_result:     WalletRecord = WalletRecord(
            phone="9395551234", customer="Test User", balance=10.0,
            account_status="Open", can_log_on=True, excluded_areas="",
            suspension="", failed_clawbacks="0/0",
            verification_state="Done manually", language="USA English",
        )
        self._deposit_result:    DepositOutcome = DepositOutcome(
            phone="9395551234", amount=4.0,
            balance_before=10.0, balance_after=14.0,
            evidence_path=None, error=None, ledger_ref="LEDGER-42",
        )
        self._voucher_result:    VoucherOutcome = VoucherOutcome(
            phone="9395551234", voucher_type="FTDM",
            amount=4.0, submitted=True, confirmation_text="Voucher created",
            error=None, evidence_path=None,
        )
        self._role_result:       OperatorRoleCheckResult = OperatorRoleCheckResult(
            ok=True, adjust_balance_visible=True, manage_vouchers_visible=True,
            notes="probe ok", error=None,
        )
        self.deposit_calls: list[dict] = []
        self.verify_calls:  list[dict] = []

    def verify_customer(self, phone: str, *, screenshot=None) -> WalletRecord:
        self.verify_calls.append({"phone": phone, "screenshot": screenshot})
        return self._verify_result

    def deposit(self, phone: str, amount: float, **kwargs) -> DepositOutcome:
        self.deposit_calls.append({"phone": phone, "amount": amount, **kwargs})
        return self._deposit_result

    def issue_voucher(self, phone: str, voucher_type: str, amount: float, **kwargs) -> VoucherOutcome:
        return self._voucher_result

    def verify_operator_role(self, test_phone: str) -> OperatorRoleCheckResult:
        return self._role_result


@pytest.fixture
def stub_client() -> _StubCitrixClient:
    """Patch _build_client_in_pw_thread so tests get a stub. The dedicated
    Playwright worker thread still runs (it does nothing harmful with a
    stub client), and _pw_call still goes through it — this exercises the
    same code path production uses, just with Playwright replaced."""
    stub = _StubCitrixClient()
    http_server._client = None
    http_server._config = None

    def _fake_build():
        if http_server._client is None:
            http_server._client = stub  # type: ignore[assignment]
        return http_server._client

    with patch.object(http_server, "_build_client_in_pw_thread", _fake_build):
        yield stub

    http_server._client = None
    http_server._config = None


@pytest.fixture
def client(stub_client) -> TestClient:
    return TestClient(http_server.app)


_AUTH = {"Authorization": "Bearer test-token-abc"}


# ─── Auth ────────────────────────────────────────────────────────────────

class TestAuth:
    def test_missing_token_is_401(self, client: TestClient) -> None:
        r = client.post("/verify", json={"phone": "9395551234"})
        assert r.status_code == 401

    def test_wrong_token_is_401(self, client: TestClient) -> None:
        r = client.post("/verify", json={"phone": "9395551234"},
                        headers={"Authorization": "Bearer wrong"})
        assert r.status_code == 401

    def test_missing_token_env_is_503(self, client: TestClient) -> None:
        """Fail-closed: if the operator forgot to set WININ_SIDECAR_TOKEN,
        we refuse all requests rather than serve unauthenticated."""
        with patch.dict(os.environ, {}, clear=False):
            # Remove WININ_SIDECAR_TOKEN for the duration of this test
            saved = os.environ.pop("WININ_SIDECAR_TOKEN", None)
            try:
                r = client.post("/verify", json={"phone": "9395551234"}, headers=_AUTH)
                assert r.status_code == 503
                assert "token not configured" in r.json()["detail"]
            finally:
                if saved is not None:
                    os.environ["WININ_SIDECAR_TOKEN"] = saved


# ─── /healthz ────────────────────────────────────────────────────────────

class TestHealthz:
    def test_returns_expected_shape(self, client: TestClient) -> None:
        # healthz is unauthenticated; safe for monitors.
        r = client.get("/healthz")
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert body["session_state"] in {"warm", "cold"}
        assert "execute_enabled" in body
        assert "store_path" in body
        assert "operator_nickname" in body


# ─── /verify ─────────────────────────────────────────────────────────────

class TestVerify:
    def test_returns_full_wallet_with_compliance_block_null(
        self, client: TestClient, stub_client: _StubCitrixClient,
    ) -> None:
        r = client.post("/verify", json={"phone": "9395551234"}, headers=_AUTH)
        assert r.status_code == 200
        body = r.json()
        assert body["phone"]    == "9395551234"
        assert body["customer"] == "Test User"
        assert body["balance"]  == 10.0
        # Compliance gate computed server-side: this stub returns a clean
        # banner, so complianceBlock is null.
        assert body["compliance_block"] is None
        assert stub_client.verify_calls == [
            {"phone": "9395551234", "screenshot": None},
        ]

    def test_compliance_block_populated_when_account_closed(
        self, client: TestClient, stub_client: _StubCitrixClient,
    ) -> None:
        stub_client._verify_result = WalletRecord(
            phone="9395551234", customer="Test", balance=0.0,
            account_status="Closed", can_log_on=True, excluded_areas="",
            suspension="", failed_clawbacks="0/0",
            verification_state="Done", language="USA English",
        )
        r = client.post("/verify", json={"phone": "9395551234"}, headers=_AUTH)
        assert r.status_code == 200
        body = r.json()
        assert body["compliance_block"] is not None
        assert "Closed" in body["compliance_block"]

    def test_returns_null_customer_when_lookup_fails(
        self, client: TestClient, stub_client: _StubCitrixClient,
    ) -> None:
        stub_client._verify_result = WalletRecord(
            phone="9395551234", customer=None, balance=None,
        )
        r = client.post("/verify", json={"phone": "9395551234"}, headers=_AUTH)
        body = r.json()
        assert body["customer"] is None
        # Compliance block is None when customer is None (we never
        # compute the gate without a customer).
        assert body["compliance_block"] is None


# ─── /deposit ────────────────────────────────────────────────────────────

class TestDeposit:
    def test_refuses_when_execute_disabled(self, client: TestClient) -> None:
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "false"}):
            http_server._config = None
            r = client.post("/deposit",
                            json={"phone": "9395551234", "amount": 4.0},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200
        body = r.json()
        assert body["error"] is not None
        assert "execute disabled" in body["error"]

    def test_writes_when_execute_enabled(
        self, client: TestClient, stub_client: _StubCitrixClient,
    ) -> None:
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "true"}):
            http_server._config = None
            r = client.post("/deposit",
                            json={"phone": "9395551234", "amount": 4.0,
                                  "note": "ATH Movil 4/22/2026 821am Dev",
                                  "external_ref": "msg-abc"},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200
        body = r.json()
        assert body["error"]         is None
        assert body["balance_after"] == 14.0
        assert body["ledger_ref"]    == "LEDGER-42"
        assert len(stub_client.deposit_calls) == 1
        call = stub_client.deposit_calls[0]
        assert call["phone"]        == "9395551234"
        assert call["amount"]       == 4.0
        assert call["note"]         == "ATH Movil 4/22/2026 821am Dev"
        assert call["external_ref"] == "msg-abc"

    def test_surfaces_semantic_failure_as_http_200(
        self, client: TestClient, stub_client: _StubCitrixClient,
    ) -> None:
        stub_client._deposit_result = DepositOutcome(
            phone="9395551234", amount=4.0,
            balance_before=10.0, balance_after=None,
            evidence_path=None,
            error="deposit was submitted but post-submit balance could not be read",
            ledger_ref=None,
        )
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "true"}):
            http_server._config = None
            r = client.post("/deposit",
                            json={"phone": "9395551234", "amount": 4.0},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200
        body = r.json()
        # Semantic failure travels in the error field, NOT in the HTTP status.
        assert body["error"] is not None
        assert "could not be read" in body["error"]
        assert body["balance_after"] is None


# ─── /role-check ─────────────────────────────────────────────────────────

class TestRoleCheck:
    def test_returns_visibility_flags(
        self, client: TestClient,
    ) -> None:
        r = client.post("/role-check",
                        json={"test_phone": "9395551234"},
                        headers=_AUTH)
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert body["adjust_balance_visible"]  is True
        assert body["manage_vouchers_visible"] is True

    def test_runs_even_when_execute_disabled(
        self, client: TestClient,
    ) -> None:
        """Read-only — should work regardless of the kill switch."""
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "false"}):
            http_server._config = None
            r = client.post("/role-check",
                            json={"test_phone": "9395551234"},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200


# ─── /voucher ────────────────────────────────────────────────────────────

class TestVoucher:
    def test_refuses_when_execute_disabled(self, client: TestClient) -> None:
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "false"}):
            http_server._config = None
            r = client.post("/voucher",
                            json={"phone": "9395551234",
                                  "voucher_type": "FTDM",
                                  "amount": 4.0},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200
        body = r.json()
        assert body["error"] is not None
        assert body["submitted"] is False

    def test_issues_when_execute_enabled(
        self, client: TestClient,
    ) -> None:
        with patch.dict(os.environ, {"WININ_EXECUTE_ENABLED": "true"}):
            http_server._config = None
            r = client.post("/voucher",
                            json={"phone": "9395551234",
                                  "voucher_type": "FTDM",
                                  "amount": 4.0},
                            headers=_AUTH)
        http_server._config = None
        assert r.status_code == 200
        body = r.json()
        assert body["submitted"]         is True
        assert body["confirmation_text"] == "Voucher created"
        assert body["error"]             is None
