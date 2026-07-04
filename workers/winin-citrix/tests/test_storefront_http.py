"""Tests for the pure-HTTP StoreFront login (storefront_http.py).

Network-free: the client talks to an injected FakeSession that implements the
Receiver-for-Web protocol (Configuration → unauth challenge → GetAuthMethods →
ExplicitForms LoginAttempt → Resources/List → GetLaunchStatus → LaunchIca). This
verifies the client speaks the protocol correctly AND the single-attempt / no-
retry / fail-closed guarantees — without a live StoreFront or the shared AD
account.
"""

from __future__ import annotations

import collections

import pytest

from winin_worker.storefront_http import (
    StoreFrontHttpClient,
    run_http_login,
)
from winin_worker.storefront_rpa import StoreFrontConfig

VALID_ICA = b"[Encoding]\nInputEncoding=UTF8\n\n[WFClient]\nVersion=2\nClientName=WININ\n"
HTML_BODY = b"<!DOCTYPE html><html><body>error</body></html>"

AUTHMETHODS_XML = (
    '<AuthMethods xmlns="http://citrix.com/2011/08/authenticate">'
    '<Method name="ExplicitForms" url="ExplicitAuth/Login"/>'
    '<Method name="CitrixAGBasic" url="CitrixAuth/Login"/>'
    '</AuthMethods>'
)
RESOURCES_JSON = {"resources": [
    {"name": "PR-ST-Dispatcher", "id": "disp"},
    {"name": "PR-ST-IWCS", "id": "iwcs123",
     "launchstatusurl": "Resources/GetLaunchStatus/iwcs123",
     "launchica": "Resources/LaunchIca/iwcs123.ica"},
]}

CFG = StoreFrontConfig(
    storefront_url="http://10.101.116.41", username="TESTOP", password="pw-test-not-real",
    store_path="/Citrix/PR-STWeb", insecure=True, tile_name="PR-ST-IWCS",
)


class FakeCookies(dict):
    def set(self, k, v, **kw): self[k] = v


class FakeResp:
    def __init__(self, status=200, headers=None, text="", content=None, json_data=None):
        self.status_code = status
        self.headers = headers or {}
        self.text = text
        self._json = json_data
        self.content = content if content is not None else text.encode()

    def json(self):
        if self._json is None:
            raise ValueError("no json")
        return self._json


class FakeSession:
    """Scripts the Receiver-for-Web protocol. auth flips on a good LoginAttempt."""

    def __init__(self, *, creds_ok=True, tile=True, ica=VALID_ICA):
        self.cookies = FakeCookies()
        self.calls: collections.Counter = collections.Counter()
        self.creds_ok = creds_ok
        self.tile = tile
        self.ica = ica
        self._authed = False

    def post(self, url, data=None, headers=None, timeout=None):
        self.calls["POST"] += 1
        if "Home/Configuration" in url:
            self.cookies.set("ASP.NET_SessionId", "sess")
            self.cookies.set("CsrfToken", "csrf123")
            return FakeResp(text="<clientConfig/>")
        if "Authentication/GetAuthMethods" in url:
            return FakeResp(text=AUTHMETHODS_XML)
        if "ExplicitAuth/LoginAttempt" in url:          # must precede …/Login
            self.calls["loginattempt"] += 1
            # CSRF must have been threaded through
            assert headers.get("Csrf-Token") == "csrf123"
            if self.creds_ok:
                self.cookies.set("CtxsAuthId", "authid")
                self._authed = True
                return FakeResp(text="<AuthenticationStatus><Result>success</Result></AuthenticationStatus>")
            return FakeResp(text="<AuthenticateResponse><Label><Text>Incorrect user name or "
                                 "password</Text><Type>error</Type></Label></AuthenticateResponse>")
        if "ExplicitAuth/Login" in url:                 # form init
            return FakeResp(text="<AuthenticateResponse/>")
        if "Resources/List" in url:
            if not self._authed:
                return FakeResp(
                    headers={"CitrixWebReceiver-Authenticate":
                             'reason="TokenRequired", location="Authentication/GetAuthMethods"'},
                    json_data={"unauthorized": True}, text='{"unauthorized":true}')
            return FakeResp(json_data=(RESOURCES_JSON if self.tile else {"resources": []}), text="{}")
        if "Authentication/Logoff" in url:
            return FakeResp(text="")
        return FakeResp(text="")

    def get(self, url, headers=None, timeout=None):
        self.calls["GET"] += 1
        if "GetLaunchStatus" in url:
            return FakeResp(json_data={"status": "success"}, text='{"status":"success"}')
        if "LaunchIca" in url:
            return FakeResp(content=self.ica, text="")
        return FakeResp(text="")


# ─── unit-level protocol pieces ──────────────────────────────────────────────


def test_get_auth_methods_parses_namespaced_xml():
    c = StoreFrontHttpClient(CFG, session=FakeSession())
    c.configure()
    methods = c.get_auth_methods()
    assert methods.get("ExplicitForms") == "ExplicitAuth/Login"
    assert "CitrixAGBasic" in methods


def test_unauthenticated_challenge_detected():
    c = StoreFrontHttpClient(CFG, session=FakeSession())
    c.configure()
    assert c.resources_unauthenticated_challenge() is True


def test_csrf_header_threaded_from_cookie():
    s = FakeSession()
    c = StoreFrontHttpClient(CFG, session=s)
    c.configure()
    assert s.cookies.get("CsrfToken") == "csrf123"
    # a subsequent POST must carry it (asserted inside FakeSession.LoginAttempt)
    c.login("ExplicitAuth/Login")


# ─── full flow ───────────────────────────────────────────────────────────────


def test_happy_path(tmp_path):
    s = FakeSession()
    out = str(tmp_path / "launch.ica")
    r = run_http_login(CFG, out, session=s)
    assert r.ok is True
    assert r.logged_in and r.tile_found
    assert r.ica_size == len(VALID_ICA)
    assert r.ica_path == out
    assert s.calls["loginattempt"] == 1          # exactly one credentialed attempt


def test_bad_credentials_fail_closed_no_retry(tmp_path):
    s = FakeSession(creds_ok=False)
    r = run_http_login(CFG, str(tmp_path / "launch.ica"), session=s)
    assert r.ok is False
    assert r.auth_failure is True
    assert r.logged_in is False
    assert "rejected" in r.error and "Incorrect user name" in r.error
    assert s.calls["loginattempt"] == 1          # did NOT retry
    assert s._authed is False                    # never authenticated → never listed resources


def test_tile_not_found(tmp_path):
    s = FakeSession(tile=False)
    r = run_http_login(CFG, str(tmp_path / "launch.ica"), session=s)
    assert r.ok is False
    assert r.logged_in is True
    assert r.tile_found is False
    assert "PR-ST-IWCS" in r.error


def test_ica_invalid_content_rejected(tmp_path):
    s = FakeSession(ica=HTML_BODY)
    r = run_http_login(CFG, str(tmp_path / "launch.ica"), session=s)
    assert r.ok is False
    assert r.tile_found is True
    assert "not a Citrix launch file" in r.error


def test_ica_empty_fails_closed(tmp_path):
    s = FakeSession(ica=b"")
    r = run_http_login(CFG, str(tmp_path / "launch.ica"), session=s)
    assert r.ok is False
    assert r.tile_found is True


def test_validation_missing_config(tmp_path):
    bad = run_http_login(StoreFrontConfig("", "", ""), str(tmp_path / "x.ica"), session=FakeSession())
    assert bad.ok is False and "STOREFRONT_URL" in bad.error


def test_result_contract(tmp_path):
    r = run_http_login(CFG, str(tmp_path / "launch.ica"), session=FakeSession())
    assert r.as_dict() == {"ok": True, "ica_size": len(VALID_ICA), "error": None}
