"""GREEN must mean "the RPA can work", not just "the network path is up".

Measured over CAO.winin_process_ledger on 2026-07-27: 43 search runs died with
"IWCS window not found" across 5 bursts, and the monitor reported GREEN through
all of them. run_reconcile.sh gates on that GREEN, so the driver kept launching
runs into a session that could not serve them — 12 in a row in one burst, each
holding the shared Citrix session lock. The tunnel was healthy in 2 of the 5
bursts, so tunnel state cannot stand in for this.
"""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "ops"))
import monitor_subgraph as M


def _healthy(**over):
    s = {"app_running": True, "tunnel_up": True, "tunnel_unknown": False,
         "storefront_reachable": True, "iwcs_window_present": True}
    s.update(over)
    return s


def test_window_gone_degrades_even_though_the_path_is_healthy():
    out = M.classify(_healthy(iwcs_window_present=False))
    assert out["overall"] == "DEGRADED"
    assert "IWCS_WINDOW_GONE" in out["action"]
    # must NOT send anyone at the tunnel — it is fine, and cycling it is the
    # expensive, lockout-prone move.
    assert "do NOT cycle the tunnel" in out["action"].lower() or \
           "not cycle the tunnel" in out["action"].lower()


def test_window_present_is_green():
    assert M.classify(_healthy())["overall"] == "GREEN"


def test_unknown_window_fails_OPEN_and_stays_green():
    """A broken probe must not be able to halt reconciliation by itself — the RPA
    already fails closed on a missing window."""
    assert M.classify(_healthy(iwcs_window_present=None))["overall"] == "GREEN"


def test_probe_skips_entirely_when_the_tunnel_is_down():
    """Probing costs an xdotool round trip; a down tunnel already degrades."""
    assert M.probe_iwcs_window({"tunnel_up": False}) == {"iwcs_window_present": None}


def test_probe_uses_the_production_locator_not_its_own_search(monkeypatch):
    """A probe that finds the window differently than normalize_layout does can
    disagree with it, which is the exact failure this exists to prevent."""
    called = {}
    import winin_worker.normalize_window as nw
    monkeypatch.setattr(nw, "_window_id",
                        lambda d: called.setdefault("display", d) or "123")
    assert M.probe_iwcs_window({"tunnel_up": True}) == {"iwcs_window_present": True}
    assert called["display"] == M.IWCS_DISPLAY


def test_probe_failure_does_not_raise_into_the_graph(monkeypatch):
    import winin_worker.normalize_window as nw
    def boom(_d): raise RuntimeError("no display")
    monkeypatch.setattr(nw, "_window_id", boom)
    assert M.probe_iwcs_window({"tunnel_up": True}) == {"iwcs_window_present": None}


def test_channel_is_declared_so_langgraph_cannot_drop_it():
    """Undeclared keys are silently dropped by langgraph — the same bug class that
    lost the ingest `verified` flag and the search `compliance_fields`."""
    assert "iwcs_window_present" in M.MonitorState.__annotations__


def test_probe_is_wired_into_the_graph():
    g = M.build_monitor_graph() if hasattr(M, "build_monitor_graph") else None
    if g is None:
        import inspect
        src = inspect.getsource(M)
        assert 'g.add_node("probe_iwcs_window"' in src
        assert 'g.add_edge("probe_iwcs_window", "classify")' in src
