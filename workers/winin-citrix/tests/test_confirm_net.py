"""CONFIRM — post-commit net-reconciliation hard gate (WININ-001 durable backstop).

The actor-agnostic double-catch: after our post lands, the customer's NET IWCS
deposits for the day must equal what their ATH emails requested. net > expected
⇒ someone else (a manual employee post) also credited this deposit ⇒ HOLD.

Node-level tests with an injected ledger store — no live IWCS, no OCR.
"""
import pytest

from winin_worker import deposit_subgraph
from winin_worker.deposit_subgraph import DEPOSIT_GRAPH, confirm_net_reconciled


class _FakeNetStore:
    def __init__(self, rows, raises=False):
        self._rows = rows
        self.raises = raises

    def ledger_for(self, *, phone=None, account=None, limit=500):
        if self.raises:
            raise RuntimeError("lancedb down")
        return list(self._rows)


def _topup(cents, ref, day="07/22/2026"):
    return {"tx_type": "top-up", "credit_cents": cents, "debit_cents": 0,
            "value_date": f"{day} top-up", "reference": ref, "reconciled": "clean"}


def _state(**over):
    st = {"phone": "939-222-1269", "amount": 20.0, "submitted": True,
          "idempotency_key": "WININ-20260722-6be0d6", "expected_net_cents": 2000}
    st.update(over)
    return st


def test_over_credited_holds(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    # Employee posted $20 AND the bot posted $20 (distinct journal refs) → net $40.
    store = _FakeNetStore([_topup(2000, "97263"), _topup(2000, "97299")])
    out = confirm_net_reconciled(_state(_net_store=store))
    assert out.get("over_credited") == 2000
    assert out.get("needs_review") is True
    assert "OVER-CREDITED" in (out.get("error") or "")


def test_balanced_confirms(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    store = _FakeNetStore([_topup(2000, "97263")])       # only our post
    out = confirm_net_reconciled(_state(_net_store=store))
    assert out.get("net_confirmed") is True
    assert not out.get("error")
    assert not out.get("over_credited")


def test_under_credited_notes_not_holds(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    store = _FakeNetStore([_topup(2000, "97263")])
    out = confirm_net_reconciled(_state(expected_net_cents=4000, _net_store=store))
    assert not out.get("error")
    assert not out.get("over_credited")
    assert "under-credited" in (out.get("confirm_note") or "")


def test_windows_to_deposit_day(monkeypatch):
    # A same-amount credit on a DIFFERENT day must not count toward today's net.
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    store = _FakeNetStore([_topup(2000, "97263"), _topup(2000, "88888", day="07/20/2026")])
    out = confirm_net_reconciled(_state(_net_store=store))
    assert out.get("net_confirmed") is True          # only today's $20 counts → balanced
    assert not out.get("over_credited")


def test_skips_without_expected_total():
    store = _FakeNetStore([_topup(2000, "97263"), _topup(2000, "97299")])
    out = confirm_net_reconciled(_state(expected_net_cents=None, _net_store=store))
    assert not out.get("error") and not out.get("over_credited")


def test_kill_switch_off(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "off")
    store = _FakeNetStore([_topup(2000, "97263"), _topup(2000, "97299")])
    out = confirm_net_reconciled(_state(_net_store=store))
    assert not out.get("over_credited")              # disabled → no gate

@pytest.mark.parametrize("skip", [
    {"submitted": False}, {"observe_only": True}, {"error": "upstream failed"}])
def test_skips_on_non_post_states(skip):
    store = _FakeNetStore([_topup(2000, "a"), _topup(2000, "b")])
    out = confirm_net_reconciled(_state(_net_store=store, **skip))
    assert not out.get("over_credited")


def test_undeterminable_date_defers(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    store = _FakeNetStore([_topup(2000, "a"), _topup(2000, "b")])
    out = confirm_net_reconciled(_state(idempotency_key="no-date-here", _net_store=store))
    assert not out.get("error") and not out.get("over_credited")
    assert "deferred" in (out.get("confirm_note") or "")


def test_ledger_unreadable_defers_not_crashes(monkeypatch):
    monkeypatch.setenv("WININ_NET_CONFIRM", "on")
    out = confirm_net_reconciled(_state(_net_store=_FakeNetStore([], raises=True)))
    assert not out.get("error") and not out.get("over_credited")
    assert "unreadable" in (out.get("confirm_note") or "")


def test_confirm_node_sits_after_strict_zero_before_end():
    g = DEPOSIT_GRAPH.get_graph()
    preds = {e.source for e in g.edges if e.target == "confirm_net_reconciled"}
    assert preds == {"strict_zero_check"}, f"CONFIRM must follow strict_zero_check; got {preds}"
