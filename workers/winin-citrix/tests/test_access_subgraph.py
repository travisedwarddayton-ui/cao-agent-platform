"""Offline tests for the LangGraph IWCS access chain.

A FakeAccessOps stands in for every OS effect, so the whole state machine — the
gates, the conditional EULA, the fail-closed field location, the single-attempt
login, the logged-in verification — is exercised with no VPN, no display, and
zero lockout risk.
"""
import pathlib
import sys

import pytest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.access_subgraph import (  # noqa: E402
    EulaOutcome, LoginFields, StoreFrontOutcome, build_access_graph,
)

NOOP_SLEEP = lambda _s: None  # noqa: E731
_UNSET = object()             # distinguish "not passed" from an explicit None


class FakeAccessOps:
    """Scripted AccessOps recording every call for assertions."""

    def __init__(self, *, clean=True, tunnel=True,
                 storefront=None, render_windows=3,
                 eula=None, on_login=True, fields=_UNSET, titles_after=None):
        self.clean = clean
        self.tunnel = tunnel
        self.storefront = storefront or StoreFrontOutcome(ok=True, ica_valid=True, ica_size=4096)
        self.render_windows = render_windows
        self.eula = eula or EulaOutcome(present=False, accepted=False, detail="none")
        self.on_login = on_login
        self.fields = LoginFields(394, 248, 394, 283, "ocr+cc") if fields is _UNSET else fields
        self.titles_after = list(titles_after or ["Integrated Wallet :: Customer search"])
        self.calls: list[str] = []
        self.submitted_with = None

    def preflight_clean(self):
        self.calls.append("preflight_clean"); return self.clean

    def connect_vpn(self):
        self.calls.append("connect_vpn")

    def tunnel_up(self):
        self.calls.append("tunnel_up"); return self.tunnel

    def storefront_login(self, ica_path):
        self.calls.append("storefront_login"); return self.storefront

    def launch_wfica(self, ica_path):
        self.calls.append("launch_wfica")

    def render_window_count(self):
        self.calls.append("render_window_count"); return self.render_windows

    def dismiss_eula(self, timeout):
        self.calls.append("dismiss_eula"); return self.eula

    def on_login_page(self):
        self.calls.append("on_login_page"); return self.on_login

    def screenshot(self, path):
        self.calls.append("screenshot")

    def locate_login_fields(self, shot_path):
        self.calls.append("locate_login_fields"); return self.fields

    def submit_login(self, username, password, fields):
        self.calls.append("submit_login")
        self.submitted_with = (username, password, fields)
        # Mirrors the real ops: True = form verified + submitted, False = the
        # pre-submit guard aborted (focus lost / field mismatch). Tests can set
        # self.submit_returns = False to exercise the fail-closed branch.
        return getattr(self, "submit_returns", True)

    def window_titles(self):
        self.calls.append("window_titles"); return self.titles_after

    def teardown(self):
        self.calls.append("teardown")


def _state(ops, **over):
    s = {
        "ops": ops,
        "iwcs_username": "test.user",
        "iwcs_password": "pw-not-real",
        "ica_path": "/tmp/x.ica",
        "work_dir": "/tmp/winin-test",
        "tunnel_timeout": 2.0,
        "render_timeout": 2.0,
        "eula_timeout": 1.0,
        "sleep": NOOP_SLEEP,
    }
    s.update(over)
    return s


@pytest.fixture(scope="module")
def graph():
    return build_access_graph()


# ── happy path ────────────────────────────────────────────────────────────────

def test_happy_path_reaches_console(graph):
    ops = FakeAccessOps()
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is True
    assert out["logged_in"] is True
    assert out.get("error") is None
    assert out["login_submitted"] is True
    # exactly one credentialed submission, with the located fields
    assert ops.calls.count("submit_login") == 1
    assert ops.submitted_with[0] == "test.user"
    assert ops.submitted_with[2].method == "ocr+cc"


def test_presubmit_guard_aborts_without_session(graph):
    """When submit_login's pre-submit guard aborts (username field didn't read
    back correctly), the graph must fail closed: no session, a clear error, and
    NO login_submitted — the exact protection against the 2026-07-14 lockout."""
    ops = FakeAccessOps()
    ops.submit_returns = False           # guard tripped inside submit_login
    out = graph.invoke(_state(ops))
    assert ops.calls.count("submit_login") == 1   # form was filled...
    assert out.get("login_submitted") is not True  # ...but NOT submitted
    assert out.get("session_ready") is not True
    assert "verification" in (out.get("error") or "").lower()


def test_eula_present_is_accepted(graph):
    ops = FakeAccessOps(eula=EulaOutcome(present=True, accepted=True, detail="accepted"))
    out = graph.invoke(_state(ops))
    assert out["eula_present"] is True and out["eula_accepted"] is True
    assert out["session_ready"] is True


def test_eula_absent_is_not_an_error(graph):
    ops = FakeAccessOps(eula=EulaOutcome(present=False, accepted=False, detail="none"))
    out = graph.invoke(_state(ops))
    assert out["eula_present"] is False
    assert out.get("error") is None and out["session_ready"] is True


# ── gates / fail-closed ─────────────────────────────────────────────────────────

def test_preflight_dirty_refuses_to_connect(graph):
    ops = FakeAccessOps(clean=False)
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is False
    assert "NOT CLEAN" in out["error"]
    assert "connect_vpn" not in ops.calls           # never dialed the VPN
    assert "submit_login" not in ops.calls


def test_tunnel_never_up_is_hard_stop(graph):
    ops = FakeAccessOps(tunnel=False)
    out = graph.invoke(_state(ops))
    assert out["tunnel_up"] is False
    assert "no retry" in out["error"]
    assert "storefront_login" not in ops.calls      # short-circuited
    assert "submit_login" not in ops.calls


def test_invalid_ica_stops(graph):
    ops = FakeAccessOps(storefront=StoreFrontOutcome(ok=False, ica_valid=False, ica_size=0, error="500"))
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is False
    assert "valid .ica" in out["error"]
    assert "launch_wfica" not in ops.calls
    assert "submit_login" not in ops.calls


def test_render_timeout_stops(graph):
    ops = FakeAccessOps(render_windows=1)               # < 2 windows == not painted
    out = graph.invoke(_state(ops))
    assert out["rendered"] is False
    assert "did not paint" in out["error"]
    assert "submit_login" not in ops.calls


def test_login_page_absent_no_submit(graph):
    ops = FakeAccessOps(on_login=False)
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is False
    assert "login window absent" in out["error"]
    assert "submit_login" not in ops.calls           # fail-closed


def test_field_location_fail_is_fail_closed(graph):
    ops = FakeAccessOps(fields=None)                 # locator couldn't find inputs
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is False
    assert "fail-closed" in out["error"]
    assert "Account untouched" in out["error"]
    assert "submit_login" not in ops.calls           # typed NOTHING


def test_missing_credentials_refuses_submit(graph):
    ops = FakeAccessOps()
    out = graph.invoke(_state(ops, iwcs_password=""))
    assert out["session_ready"] is False
    assert "credentials" in out["error"]
    assert "submit_login" not in ops.calls


# ── single-attempt + verification ───────────────────────────────────────────────

def test_login_submitted_once_but_verify_fails(graph):
    # We DID submit once (single attempt), but the console still shows Login →
    # verify fails, session not ready. No second attempt anywhere.
    ops = FakeAccessOps(titles_after=["Integrated Wallet :: Login"])
    out = graph.invoke(_state(ops))
    assert out["login_submitted"] is True
    assert ops.calls.count("submit_login") == 1
    assert out["session_ready"] is False
    assert out["logged_in"] is False


def test_customer_search_title_counts_as_logged_in(graph):
    ops = FakeAccessOps(titles_after=["chrome helper", "Integrated Wallet :: Customer search"])
    out = graph.invoke(_state(ops))
    assert out["session_ready"] is True


def test_no_ops_injected_errors_cleanly(graph):
    out = graph.invoke({"iwcs_username": "u", "iwcs_password": "p", "ica_path": "/tmp/x.ica",
                        "sleep": NOOP_SLEEP})
    assert out["session_ready"] is False
    assert "no AccessOps" in out["error"]
