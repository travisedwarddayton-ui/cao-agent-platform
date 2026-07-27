"""Offline tests for the read-only winin state monitor.

The critical assertions are the negative ones: the graph must have no path that
connects, reconnects or restarts anything, no matter what state it observes.
"""

import json
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from ops import monitor_subgraph as ms  # noqa: E402


class FakeOps:
    def __init__(self, containers=None, tunnel=None, tcp=True, now=1_000_000.0):
        self._containers = containers or {}
        self._tunnel = tunnel
        self._tcp = tcp
        self._now = now
        self.calls = []

    def container(self, name):
        self.calls.append(("container", name))
        return self._containers.get(name, {
            "running": False, "status": "absent", "exit_code": None,
            "started_at": None, "finished_at": None,
        })

    def tunnel_up_in(self, container):
        self.calls.append(("tunnel_up_in", container))
        return self._tunnel

    def storefront_ok_in(self, container, url, timeout):
        self.calls.append(("storefront_ok_in", container, url))
        return self._tcp

    def now(self):
        return self._now


def _running(started_at="2026-07-21T12:00:00.000000000Z"):
    return {"running": True, "status": "running", "exit_code": 0,
            "started_at": started_at, "finished_at": None}


def _exited(code=1, finished_at="2026-07-17T19:55:28.185749213Z"):
    return {"running": False, "status": "exited", "exit_code": code,
            "started_at": "2026-07-17T11:55:00.000000000Z", "finished_at": finished_at}


@pytest.fixture(autouse=True)
def _tmp_state(tmp_path, monkeypatch):
    monkeypatch.setattr(ms, "STATE_DIR", tmp_path / "monitor")
    monkeypatch.setattr(ms, "LEDGER", tmp_path / "monitor" / "state.jsonl")
    monkeypatch.setattr(ms, "LATEST", tmp_path / "monitor" / "latest.json")


# ── the guarantee that matters ───────────────────────────────────────────────

def test_no_node_can_connect_or_restart():
    """No remediation surface: MonitorOps exposes read-only verbs only."""
    verbs = {n for n in dir(ms.MonitorOps) if not n.startswith("_")}
    assert verbs == {"container", "tunnel_up_in", "storefront_ok_in", "now"}


def test_graph_contains_only_readonly_nodes():
    """The compiled graph is exactly the probe/classify/record set. Any node
    added later that could remediate has to break this test first.

    `probe_iwcs_window` was added 2026-07-27 and reviewed against that bar: it
    calls normalize_window._window_id, which runs `xdotool search --name` and
    nothing else. It does not activate, move, resize or close the window, and it
    cannot reach the tunnel or any container. Note the contrast with
    normalize_window.normalize() itself, which DOES mutate (windowactivate,
    windowmove, windowsize) and therefore must never be called from here.
    """
    nodes = set(ms.build_graph().get_graph().nodes) - {"__start__", "__end__"}
    assert nodes == {
        "probe_app", "probe_vpn_container", "probe_tunnel",
        "probe_session_budget", "probe_storefront", "probe_iwcs_window",
        "classify", "record",
    }


def test_subprocess_ops_issues_no_mutating_docker_verbs():
    """Guards the production impl specifically: every docker call it can make is
    a read. `exec ... ip route` reads a routing table; nothing starts or stops."""
    import ast
    import inspect

    tree = ast.parse(inspect.getsource(ms.SubprocessMonitorOps))
    literals = {n.value for n in ast.walk(tree)
                if isinstance(n, ast.Constant) and isinstance(n.value, str)}
    # Every docker subcommand this class can emit, by exact token.
    docker_verbs = literals & {
        "inspect", "exec", "run", "start", "stop", "restart", "kill",
        "up", "down", "compose", "create", "rm",
    }
    assert docker_verbs == {"inspect", "exec"}, f"mutating docker verb present: {docker_verbs}"
    assert "openfortivpn" not in literals


def test_tunnel_down_never_touches_anything_but_probes():
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    row = ms.run_once(ops)
    assert row["overall"] == "DEGRADED"
    assert "NEEDS_GO_AHEAD" in row["action"]
    assert all(c[0] in {"container", "tunnel_up_in", "storefront_ok_in"} for c in ops.calls)


# ── layer independence ───────────────────────────────────────────────────────

def test_app_healthy_while_tunnel_dead_is_degraded_not_down():
    """The premise under test: app up + account connected does NOT imply tunnel
    up. They are independent layers and the verdict must say so."""
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    row = ms.run_once(ops)
    assert row["app_running"] is True
    assert row["tunnel_up"] is False
    assert row["overall"] == "DEGRADED"


def test_app_down_is_down():
    ops = FakeOps(containers={ms.VPN_CONTAINER: _exited()})
    row = ms.run_once(ops)
    assert row["overall"] == "DOWN"
    assert "APP_DOWN" in row["action"]


def test_storefront_not_probed_when_tunnel_down():
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    ms.run_once(ops)
    assert not any(c[0] == "storefront_ok_in" for c in ops.calls)


def test_all_green():
    ops = FakeOps(
        containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _running()},
        tunnel=True, tcp=True,
        now=ms._parse_docker_ts("2026-07-21T12:00:00.000000000Z") + 600,
    )
    row = ms.run_once(ops)
    assert row["overall"] == "GREEN"
    assert row["action"] == "OK"
    assert row["storefront_reachable"] is True


def test_tunnel_up_but_storefront_down_does_not_blame_the_tunnel():
    ops = FakeOps(
        containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _running()},
        tunnel=True, tcp=False,
        now=ms._parse_docker_ts("2026-07-21T12:00:00.000000000Z") + 600,
    )
    row = ms.run_once(ops)
    assert row["tunnel_up"] is True
    assert row["overall"] == "DEGRADED"
    assert "Do NOT cycle the tunnel" in row["action"]


# ── fail-closed probing ──────────────────────────────────────────────────────

def test_unreadable_tunnel_is_unknown_not_up():
    ops = FakeOps(
        containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _running()},
        tunnel=None,
    )
    row = ms.run_once(ops)
    assert row["tunnel_up"] is False
    assert row["tunnel_unknown"] is True
    assert row["overall"] == "UNKNOWN"


# ── the 8h ceiling ───────────────────────────────────────────────────────────

def test_budget_counts_down_from_auth_timeout():
    started = ms._parse_docker_ts("2026-07-21T12:00:00.000000000Z")
    ops = FakeOps(
        containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _running()},
        tunnel=True, now=started + 3600,
    )
    row = ms.run_once(ops)
    assert row["tunnel_age_s"] == 3600
    assert row["tunnel_budget_remaining_s"] == ms.AUTH_TIMEOUT_S - 3600
    assert row["expiry_imminent"] is False


def test_expiry_warning_fires_inside_the_last_hour():
    started = ms._parse_docker_ts("2026-07-21T12:00:00.000000000Z")
    ops = FakeOps(
        containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _running()},
        tunnel=True, now=started + ms.AUTH_TIMEOUT_S - 900,
    )
    row = ms.run_once(ops)
    assert row["expiry_imminent"] is True
    assert row["overall"] == "GREEN"
    assert "EXPIRY_WARNING" in row["action"]


def test_budget_is_none_when_tunnel_down():
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    row = ms.run_once(ops)
    assert row["tunnel_budget_remaining_s"] is None


def test_parse_docker_zero_timestamp():
    assert ms._parse_docker_ts("0001-01-01T00:00:00Z") is None
    assert ms._parse_docker_ts(None) is None
    assert ms._parse_docker_ts("2026-07-17T19:55:28.185749213Z") is not None


# ── ledger ───────────────────────────────────────────────────────────────────

def test_ledger_is_append_only(tmp_path):
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    ms.run_once(ops)
    ms.run_once(ops)
    lines = ms.LEDGER.read_text().strip().splitlines()
    assert len(lines) == 2
    assert json.loads(lines[0])["overall"] == "DEGRADED"
    assert json.loads(ms.LATEST.read_text())["overall"] == "DEGRADED"


def test_unwritable_ledger_does_not_raise(monkeypatch):
    ops = FakeOps(containers={ms.APP_CONTAINER: _running(), ms.VPN_CONTAINER: _exited()})
    monkeypatch.setattr(ms.pathlib.Path, "mkdir",
                        lambda *a, **k: (_ for _ in ()).throw(OSError("read-only fs")))
    row = ms.run_once(ops)
    assert row["_persisted"] is False
    assert row["overall"] == "DEGRADED"
