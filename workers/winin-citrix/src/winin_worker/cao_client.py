"""HTTP client for the CAO agent platform's Winin deposit endpoints.

Retries idempotent calls on transient errors (5xx, timeouts) with exponential
backoff. Never retries 4xx — those indicate validation/auth failures that
retrying won't fix, and silent retries would mask bugs.
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import Optional

import requests

log = logging.getLogger(__name__)


class CAOApiError(RuntimeError):
    """Raised when the CAO API returns an unexpected response."""

    def __init__(self, message: str, *, status: int = 0, body: Optional[object] = None) -> None:
        super().__init__(message)
        self.status = status
        self.body   = body


@dataclass(frozen=True)
class RetryPolicy:
    max_attempts:     int   = 4
    initial_delay_s:  float = 0.5
    backoff_factor:   float = 2.0
    max_delay_s:      float = 8.0


class CAOClient:
    """Thin HTTP client over the CAO Winin routes.

    Methods map 1:1 to server routes in src/server.ts. Worker-only routes
    (submit, executed) include the X-Winin-Worker-Token header; everything
    else falls back to session auth, which this client does not use (reads
    are available via list/get/summary when desired, but the worker only
    needs submit + approved-polling + executed).
    """

    def __init__(
        self,
        base_url:     str,
        worker_token: str,
        *,
        timeout_s:    float        = 15.0,
        retry_policy: RetryPolicy  = RetryPolicy(),
        session:      Optional[requests.Session] = None,
    ) -> None:
        if not base_url:     raise ValueError("base_url is required")
        if not worker_token: raise ValueError("worker_token is required")
        self.base_url     = base_url.rstrip("/")
        self.worker_token = worker_token
        self.timeout_s    = timeout_s
        self.retry        = retry_policy
        self.session      = session or requests.Session()

    # ─── low-level request with retry ────────────────────────────────────

    def _request(
        self,
        method:     str,
        path:       str,
        *,
        json_body:  Optional[dict] = None,
        params:     Optional[dict] = None,
        worker_auth: bool = False,
    ) -> requests.Response:
        url = f"{self.base_url}{path}"
        headers = {"Accept": "application/json"}
        if worker_auth:
            headers["X-Winin-Worker-Token"] = self.worker_token
        if json_body is not None:
            headers["Content-Type"] = "application/json"

        delay = self.retry.initial_delay_s
        last_err: Optional[Exception] = None
        for attempt in range(1, self.retry.max_attempts + 1):
            try:
                resp = self.session.request(
                    method, url,
                    headers=headers, json=json_body, params=params,
                    timeout=self.timeout_s,
                )
            except (requests.ConnectionError, requests.Timeout) as err:
                last_err = err
                log.warning("transient network error on %s %s (attempt %d/%d): %s",
                            method, url, attempt, self.retry.max_attempts, err)
                if attempt == self.retry.max_attempts:
                    raise CAOApiError(f"network error after {attempt} attempts: {err}") from err
                time.sleep(min(delay, self.retry.max_delay_s))
                delay *= self.retry.backoff_factor
                continue

            # Retry on 5xx but NOT on 4xx
            if resp.status_code >= 500 and attempt < self.retry.max_attempts:
                log.warning("server error %d on %s %s (attempt %d/%d)",
                            resp.status_code, method, url, attempt, self.retry.max_attempts)
                time.sleep(min(delay, self.retry.max_delay_s))
                delay *= self.retry.backoff_factor
                continue
            return resp
        # Should not reach here — network branch raises, loop exits via return.
        raise CAOApiError(f"unreachable: retries exhausted ({last_err})")

    @staticmethod
    def _parse_json(resp: requests.Response) -> dict:
        try:
            return resp.json()
        except ValueError as err:
            raise CAOApiError(
                f"response was not JSON (status {resp.status_code}): {resp.text[:200]!r}",
                status=resp.status_code,
            ) from err

    # ─── API methods ──────────────────────────────────────────────────────

    def submit_proposal(self, payload: dict) -> dict:
        """POST /api/winin/deposits. Worker token. Idempotent on emailId for pending rows.

        Returns the stored document on success. Raises CAOApiError on 4xx/5xx
        (including 409 when the proposal already exists in a non-pending state).
        """
        resp = self._request("POST", "/api/winin/deposits",
                             json_body=payload, worker_auth=True)
        if resp.status_code in (200, 201):
            return self._parse_json(resp)
        raise CAOApiError(
            f"submit_proposal failed: {resp.status_code} {resp.text[:400]}",
            status=resp.status_code, body=resp.text,
        )

    def list_approved(self, limit: int = 100) -> list[dict]:
        """GET /api/winin/deposits?status=approved. Worker token accepted.

        The server's /api/winin/deposits prefix accepts either a session
        cookie or the X-Winin-Worker-Token header. The worker uses the
        token; approvals must still come from a logged-in human via the UI.
        """
        resp = self._request("GET", "/api/winin/deposits",
                             params={"status": "approved", "limit": limit},
                             worker_auth=True)
        if resp.status_code == 200:
            body = self._parse_json(resp)
            deposits = body.get("deposits", [])
            if not isinstance(deposits, list):
                raise CAOApiError(f"expected deposits to be a list, got {type(deposits).__name__}")
            return deposits
        raise CAOApiError(
            f"list_approved failed: {resp.status_code} {resp.text[:400]}",
            status=resp.status_code, body=resp.text,
        )

    def record_execution(self, proposal_id: str, result: dict) -> dict:
        """POST /api/winin/deposits/:id/executed. Worker token.

        Transitions an approved row → executed (or failed, if result['error']
        is non-null). Must be called exactly once per approved row; a second
        call returns 409.
        """
        if not proposal_id:    raise ValueError("proposal_id is required")
        if not result.get("txId"): raise ValueError("result.txId is required")
        resp = self._request(
            "POST", f"/api/winin/deposits/{proposal_id}/executed",
            json_body=result, worker_auth=True,
        )
        if resp.status_code == 200:
            return self._parse_json(resp)
        raise CAOApiError(
            f"record_execution failed: {resp.status_code} {resp.text[:400]}",
            status=resp.status_code, body=resp.text,
        )
