"""Offline tests for the end-to-end IWCS graph composition (access→deposit→voucher).

The three subgraphs are injected as fakes (objects exposing ``.invoke``), so we
assert the COMPOSITION contract — the conditional gates and the always-runs
teardown sink — without a VPN, a display, or the app-leg coordinate calibration.
"""
import pathlib
import sys

import pytest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.iwcs_graph import build_iwcs_graph  # noqa: E402


class FakeGraph:
    """Stands in for a compiled subgraph: returns a fixed result, records input."""

    def __init__(self, result):
        self.result = dict(result)
        self.seen = None
        self.calls = 0

    def invoke(self, state):
        self.calls += 1
        self.seen = dict(state)
        out = dict(state)
        out.update(self.result)
        return out


class FakeOps:
    def __init__(self):
        self.torn = 0

    def teardown(self):
        self.torn += 1


def _state(**over):
    s = {
        "ops": FakeOps(),
        "iwcs_username": "u", "iwcs_password": "p", "ica_path": "/tmp/x.ica",
        "phone": "5551234567", "customer_name": "Ada L", "amount": 130.0,
        "is_first_deposit": True, "idempotency_key": "k1",
    }
    s.update(over)
    return s


def test_full_happy_path_runs_all_three_then_teardown():
    access = FakeGraph({"session_ready": True})
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    g = build_iwcs_graph(access, deposit, voucher)
    st = _state()
    out = g.invoke(st)
    assert access.calls == 1 and deposit.calls == 1 and voucher.calls == 1
    assert out["session_ready"] and out["deposit_submitted"] and out["voucher_submitted"]
    assert out["torn_down"] is True
    assert st["ops"].torn == 1
    # voucher received the deposit amount to match
    assert voucher.seen["deposit_amount"] == 130.0


def test_access_fail_skips_app_legs_but_tears_down():
    access = FakeGraph({"session_ready": False, "error": "tunnel"})
    deposit = FakeGraph({"submitted": True})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher)
    st = _state()
    out = g.invoke(st)
    assert deposit.calls == 0 and voucher.calls == 0      # never touched
    assert out["torn_down"] is True and st["ops"].torn == 1
    assert out.get("error")


def test_deposit_fail_skips_voucher_but_tears_down():
    access = FakeGraph({"session_ready": True})
    deposit = FakeGraph({"submitted": False, "error": "coords not calibrated"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher)
    st = _state()
    out = g.invoke(st)
    assert deposit.calls == 1 and voucher.calls == 0
    assert "deposit:" in out["error"]
    assert out["torn_down"] is True and st["ops"].torn == 1


def test_not_first_deposit_skips_voucher():
    access = FakeGraph({"session_ready": True})
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher)
    out = g.invoke(_state(is_first_deposit=False))
    assert deposit.calls == 1 and voucher.calls == 0
    assert out["deposit_submitted"] is True
    assert out["torn_down"] is True


def test_voucher_failure_is_non_fatal_deposit_stands():
    # D-007: a voucher error must NOT roll back the posted deposit.
    access = FakeGraph({"session_ready": True})
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": False, "error": "voucher form not found"})
    g = build_iwcs_graph(access, deposit, voucher)
    out = g.invoke(_state())
    assert voucher.calls == 1
    assert out["deposit_submitted"] is True          # deposit stands
    assert out["voucher_submitted"] is False
    assert out["torn_down"] is True


def test_teardown_runs_even_if_ops_teardown_raises():
    class BoomOps:
        def teardown(self):
            raise RuntimeError("pkill failed")

    access = FakeGraph({"session_ready": False, "error": "x"})
    g = build_iwcs_graph(access, FakeGraph({}), FakeGraph({}))
    out = g.invoke(_state(ops=BoomOps()))
    assert out["torn_down"] is True                  # marked done despite the raise
