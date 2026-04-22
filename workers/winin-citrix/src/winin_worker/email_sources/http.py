"""HTTP-backed email source — reads from the CAO platform's Gmail relay.

The CAO server exposes:
    GET  /api/winin/emails/unprocessed                     → {count, emails:[...]}
    POST /api/winin/emails/<messageId>/processed           → {ok: true}

Both require either a session cookie (user) or the X-Winin-Worker-Token
header (worker). This source uses the worker token — the same shared
secret used for deposit submission. A single secret keeps ops simple;
the server's routing ensures the worker can only read from the inbox a
logged-in user has explicitly designated as the deposit source.

This is the production source. Filesystem source is kept for tests and
for dev in disconnected environments.
"""
from __future__ import annotations

import logging
from typing import Iterable, List
from urllib.parse import quote

import requests

from .base import EmailSource, EmailSourceError

log = logging.getLogger(__name__)


class HttpEmailSource(EmailSource):
    def __init__(
        self,
        base_url:      str,
        worker_token:  str,
        *,
        timeout_s:     float = 20.0,
        session:       requests.Session | None = None,
        fetch_limit:   int = 50,
    ) -> None:
        if not base_url:     raise ValueError("base_url is required")
        if not worker_token: raise ValueError("worker_token is required")
        self.base_url     = base_url.rstrip("/")
        self.worker_token = worker_token
        self.timeout_s    = timeout_s
        self.fetch_limit  = fetch_limit
        self.session      = session or requests.Session()

    @property
    def _headers(self) -> dict:
        return {
            "X-Winin-Worker-Token": self.worker_token,
            "Accept":               "application/json",
        }

    def fetch_unprocessed(self) -> Iterable[dict]:
        url = f"{self.base_url}/api/winin/emails/unprocessed"
        try:
            resp = self.session.get(
                url,
                headers=self._headers,
                params={"limit": self.fetch_limit},
                timeout=self.timeout_s,
            )
        except (requests.ConnectionError, requests.Timeout) as err:
            raise EmailSourceError(f"could not reach {url}: {err}") from err

        if resp.status_code == 404:
            # No deposit inbox configured — surface a specific error so the
            # operator knows to run the connect flow, not a generic failure.
            raise EmailSourceError(
                "CAO server has no Winin deposit inbox configured. "
                "Open the Sportsbook → Finance tile and click 'Connect deposit inbox'."
            )
        if resp.status_code == 401:
            body = (resp.text or "")[:200]
            raise EmailSourceError(
                f"CAO server could not authenticate Gmail for the Winin inbox: {body}"
            )
        if resp.status_code >= 400:
            raise EmailSourceError(
                f"GET {url} returned {resp.status_code}: {resp.text[:200]}"
            )

        try:
            body = resp.json()
        except ValueError as err:
            raise EmailSourceError(f"non-JSON response from {url}: {err}") from err

        emails = body.get("emails")
        if not isinstance(emails, list):
            raise EmailSourceError(f"response missing 'emails' list: {body!r}")
        validated: List[dict] = []
        for e in emails:
            if not isinstance(e, dict):
                raise EmailSourceError(f"email entry is not an object: {e!r}")
            if "id" not in e or "body" not in e:
                raise EmailSourceError(f"email entry missing id/body: {e!r}")
            validated.append(e)
        log.info("fetched %d unprocessed email(s) from %s", len(validated), url)
        return validated

    def mark_processed(self, email_id: str) -> None:
        if not email_id:
            raise EmailSourceError("email_id is required")
        url = f"{self.base_url}/api/winin/emails/{quote(email_id, safe='')}/processed"
        try:
            resp = self.session.post(url, headers=self._headers, timeout=self.timeout_s)
        except (requests.ConnectionError, requests.Timeout) as err:
            raise EmailSourceError(f"could not POST {url}: {err}") from err
        if resp.status_code >= 400:
            raise EmailSourceError(
                f"POST {url} returned {resp.status_code}: {resp.text[:200]}"
            )
        log.info("marked %s processed on CAO relay", email_id)
