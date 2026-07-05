"""Offline tests for the end-to-end IWCS graph composition
(access→search→deposit→voucher).

The four subgraphs are injected as fakes (objects exposing ``.invoke``), so we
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


def _found(**over):
    """A search fake that resolves the customer (the happy gate)."""
    r = {"found": True, "customer": "Ada L"}
    r.update(over)
    return FakeGraph(r)


def test_full_happy_path_runs_all_legs_then_teardown():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert access.calls == 1 and search.calls == 1 and deposit.calls == 1 and voucher.calls == 1
    assert out["session_ready"] and out["customer_found"]
    assert out["deposit_submitted"] and out["voucher_submitted"]
    assert out["torn_down"] is True and st["ops"].torn == 1
    assert voucher.seen["deposit_amount"] == 130.0
    # search received the email's expected name to match against
    assert search.seen["expected_name"] == "Ada L"


def test_access_fail_skips_all_app_legs_but_tears_down():
    access = FakeGraph({"session_ready": False, "error": "tunnel"})
    search = _found()
    deposit = FakeGraph({"submitted": True})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 0 and deposit.calls == 0 and voucher.calls == 0   # never touched
    assert out["torn_down"] is True and st["ops"].torn == 1
    assert out.get("error")


def test_search_not_found_skips_deposit_but_tears_down():
    """A not-found / mismatched customer must never reach the money-moving legs."""
    access = FakeGraph({"session_ready": True})
    search = FakeGraph({"found": False, "error": "phone 5551234567 did not resolve to a customer"})
    deposit = FakeGraph({"submitted": True})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 1 and deposit.calls == 0 and voucher.calls == 0
    assert "search:" in out["error"]
    assert out["torn_down"] is True and st["ops"].torn == 1


def test_search_updates_customer_name_from_screen():
    """The name VERIFIED on screen overrides the email spelling downstream
    (the deposit Reason / voucher context use the authoritative name)."""
    access = FakeGraph({"session_ready": True})
    search = _found(customer="Ada Lovelace")
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    out = g.invoke(_state())
    assert out["customer_name"] == "Ada Lovelace"
    assert voucher.seen["customer_name"] == "Ada Lovelace"


def test_deposit_fail_skips_voucher_but_tears_down():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": False, "error": "coords not calibrated"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 1 and deposit.calls == 1 and voucher.calls == 0
    assert "deposit:" in out["error"]
    assert out["torn_down"] is True and st["ops"].torn == 1


def test_not_first_deposit_skips_voucher():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    out = g.invoke(_state(is_first_deposit=False))
    assert deposit.calls == 1 and voucher.calls == 0
    assert out["deposit_submitted"] is True
    assert out["torn_down"] is True


def test_voucher_failure_is_non_fatal_deposit_stands():
    # D-007: a voucher error must NOT roll back the posted deposit.
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": False, "error": "voucher form not found"})
    g = build_iwcs_graph(access, deposit, voucher, search)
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
    g = build_iwcs_graph(access, FakeGraph({}), FakeGraph({}), FakeGraph({}))
    out = g.invoke(_state(ops=BoomOps()))
    assert out["torn_down"] is True                  # marked done despite the raise


# ─── G10 Tier-3 reconcile handoff ────────────────────────────────────────────


def test_reconcile_recovers_unverified_deposit_then_runs_voucher():
    """Deposit landed but effect UNVERIFIED → reconcile recovers the ref, clears the
    error, and the voucher leg proceeds against the now-confirmed deposit."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: balance_after unreadable",
                         "value_date": "04/22/2026", "balance_after": 130.75})
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "JO-99"})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 1
    assert reconcile.seen["amount"] == 130.0
    assert out.get("error") is None                          # unverified error cleared
    assert out["deposit_result"]["ledger_ref"] == "JO-99"
    assert out["deposit_result"]["effect_verified"] is True
    assert out["voucher_submitted"] is True                  # voucher proceeded


def test_reconcile_failure_skips_voucher_and_keeps_error():
    """Reconcile fails closed → the deposit stays unverified, error stands, and NO
    voucher is issued against an unverified deposit."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: balance_after unreadable"})
    reconcile = FakeGraph({"reconciled": False, "error": "3 transactions match — ambiguous"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 1
    assert "UNVERIFIED" in (out.get("error") or "")
    assert out.get("voucher_submitted") is not True
    assert voucher.calls == 0


def test_clean_deposit_skips_reconcile():
    """A deposit with a confirmed ledger_ref never invokes reconcile."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "SHOULD-NOT-BE-USED"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 0
    assert out["deposit_result"]["ledger_ref"] == "L1"
    assert out["voucher_submitted"] is True
