"""Tests for the deterministic StoreFront login RPA (storefront_rpa.py).

Engine-free: the browser work sits behind the PageDriver protocol, so the whole
login→tile→.ica orchestration is exercised with a scripted FakeDriver — no
Playwright, no network, no live StoreFront. Covers the pure helpers, the
fail-closed classification, the single-attempt (no-retry) guarantee, and the
.ica validation.
"""

from __future__ import annotations

import collections

import pytest

from winin_worker import storefront_rpa as S
from winin_worker.storefront_rpa import (
    StoreFrontConfig,
    build_target_url,
    build_wfica_command,
    login_and_capture_ica,
    looks_like_ica,
    run_login,
)

VALID_ICA = b"[Encoding]\nInputEncoding=UTF8\n\n[WFClient]\nVersion=2\nClientName=WININ\n"
HTML_BODY = b"<!DOCTYPE html><html><body>Session timed out. Please log in.</body></html>"


# ─── pure helpers ────────────────────────────────────────────────────────────


def test_build_target_url_normalises():
    assert build_target_url("https://10.101.116.41", "/Citrix/PR-STWeb") == \
        "https://10.101.116.41/Citrix/PR-STWeb/?clientDetection=false"
    # trailing slash on base + missing leading slash on path both handled
    assert build_target_url("https://h/", "Citrix/PR-STWeb/") == \
        "https://h/Citrix/PR-STWeb/?clientDetection=false"


@pytest.mark.parametrize("data,expected", [
    (VALID_ICA, True),
    (b"[ApplicationServers]\nIWCS=\nTransportDriver=TCP/IP\nAddress=10.101.116.41\n", True),
    (HTML_BODY, False),
    (b"", False),
    (b"[x]", False),                     # too short
    (b"not even ini", False),
    ("[WFClient]\nVersion=2\n" + "x" * 50, True),   # str input accepted
])
def test_looks_like_ica(data, expected):
    assert looks_like_ica(data) is expected


def test_from_env_subprocess_names():
    cfg = StoreFrontConfig.from_env({
        "STOREFRONT_URL": "https://10.101.116.41/",
        "STOREFRONT_USER": "TESTOP",
        "STOREFRONT_PASS": "pw-test-not-real",
        "STOREFRONT_STORE_PATH": "Citrix/PR-STWeb",
    })
    assert cfg.username == "TESTOP"
    assert cfg.password == "pw-test-not-real"
    assert cfg.store_path == "/Citrix/PR-STWeb"
    assert cfg.tile_name == "PR-ST-IWCS"
    assert cfg.target_url == "https://10.101.116.41/Citrix/PR-STWeb/?clientDetection=false"


def test_from_env_standalone_fallback_names_and_tile_override():
    cfg = StoreFrontConfig.from_env({
        "STOREFRONT_URL": "https://h",
        "STOREFRONT_USERNAME": "TESTOP",
        "STOREFRONT_PASSWORD": "pw-test-not-real",
        "WININ_IWCS_TILE": "PR-ST-IWCS-2",
        "STOREFRONT_INSECURE": "false",
    })
    assert cfg.username == "TESTOP"
    assert cfg.tile_name == "PR-ST-IWCS-2"
    assert cfg.insecure is False


def test_validate_reports_missing():
    assert StoreFrontConfig("", "u", "p").validate() == "STOREFRONT_URL is required"
    assert "USERNAME" in StoreFrontConfig("https://h", "", "p").validate()
    assert "PASSWORD" in StoreFrontConfig("https://h", "u", "").validate()
    assert StoreFrontConfig("https://h", "u", "p").validate() is None


def test_build_wfica_command():
    assert build_wfica_command("/x/launch.ica") == ["/opt/Citrix/ICAClient/wfica", "/x/launch.ica"]


# ─── scripted fake driver ────────────────────────────────────────────────────


class FakeDriver:
    def __init__(self, *, form_visible=True, creds_accepted=True,
                 tile_present=True, ica_bytes=VALID_ICA):
        self.form_visible_ = form_visible
        self.creds_accepted = creds_accepted
        self.tile_present = tile_present
        self.ica_bytes = ica_bytes
        self.calls: collections.Counter = collections.Counter()
        self.opened = self.closed = False
        self.last_url = None

    def open(self): self.opened = True
    def close(self): self.closed = True
    def goto(self, url): self.calls["goto"] += 1; self.last_url = url
    def login_form_visible(self, t): return self.form_visible_
    def fill_credentials(self, u, p): self.calls["fill"] += 1; self.user, self.pw = u, p
    def submit_login(self): self.calls["submit"] += 1
    def wait_password_cleared(self, t): return self.creds_accepted
    def username_field_present(self): return not self.creds_accepted
    def dismiss_not_now(self): self.calls["not_now"] += 1
    def wait_for_tile(self, name, t): self.calls["tile"] += 1; return self.tile_present

    def open_tile_capture_ica(self, name, out, t):
        self.calls["capture"] += 1
        if not self.ica_bytes:
            return 0
        with open(out, "wb") as f:
            f.write(self.ica_bytes)
        return len(self.ica_bytes)


CFG = StoreFrontConfig(
    storefront_url="https://10.101.116.41",
    username="TESTOP", password="pw-test-not-real",
    store_path="/Citrix/PR-STWeb", tile_name="PR-ST-IWCS",
)


# ─── orchestration ───────────────────────────────────────────────────────────


def test_happy_path(tmp_path):
    d = FakeDriver()
    out = str(tmp_path / "launch.ica")
    r = login_and_capture_ica(d, CFG, out)
    assert r.ok is True
    assert r.logged_in and r.login_form_shown and r.tile_found
    assert r.ica_size == len(VALID_ICA)
    assert r.ica_path == out
    assert d.user == "TESTOP" and d.pw == "pw-test-not-real"
    assert d.calls["submit"] == 1            # exactly ONE login attempt
    assert d.last_url == CFG.target_url


def test_bad_credentials_fail_closed_no_retry(tmp_path):
    d = FakeDriver(creds_accepted=False)
    r = login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"))
    assert r.ok is False
    assert r.auth_failure is True            # caller trips lockout latch
    assert r.logged_in is False
    assert d.calls["submit"] == 1            # did NOT retry after rejection
    assert d.calls["capture"] == 0           # never reached the tile


def test_session_already_valid_skips_credentials(tmp_path):
    d = FakeDriver(form_visible=False)
    out = str(tmp_path / "launch.ica")
    r = login_and_capture_ica(d, CFG, out)
    assert r.ok is True
    assert r.login_form_shown is False
    assert d.calls["fill"] == 0 and d.calls["submit"] == 0
    assert r.ica_size == len(VALID_ICA)


def test_tile_not_found(tmp_path):
    d = FakeDriver(tile_present=False)
    r = login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"))
    assert r.ok is False
    assert r.logged_in is True
    assert r.tile_found is False
    assert "PR-ST-IWCS" in r.error
    assert d.calls["capture"] == 0


def test_ica_download_empty_fails_closed(tmp_path):
    d = FakeDriver(ica_bytes=b"")
    r = login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"))
    assert r.ok is False
    assert r.tile_found is True
    assert r.ica_size == 0
    assert "did not fire" in r.error


def test_ica_html_body_rejected(tmp_path):
    d = FakeDriver(ica_bytes=HTML_BODY)
    r = login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"))
    assert r.ok is False
    assert r.tile_found is True
    assert r.ica_size == len(HTML_BODY)      # bytes landed…
    assert "not a valid Citrix launch file" in r.error   # …but content rejected


def test_target_url_override_is_used(tmp_path):
    d = FakeDriver()
    override = "https://10.101.116.41/Citrix/PR-STWeb/?clientDetection=false&x=1"
    login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"), target_url=override)
    assert d.last_url == override


def test_run_login_lifecycle_and_validation(tmp_path):
    d = FakeDriver()
    r = run_login(CFG, str(tmp_path / "launch.ica"), driver=d)
    assert r.ok is True
    assert d.opened is True and d.closed is True   # opened + closed by run_login

    bad = run_login(StoreFrontConfig("", "", ""), str(tmp_path / "x.ica"), driver=FakeDriver())
    assert bad.ok is False and "STOREFRONT_URL" in bad.error


def test_result_as_dict_matches_subprocess_contract(tmp_path):
    d = FakeDriver()
    r = login_and_capture_ica(d, CFG, str(tmp_path / "launch.ica"))
    assert r.as_dict() == {"ok": True, "ica_size": len(VALID_ICA), "error": None}
