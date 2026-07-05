"""Tests for the AML / velocity preflight subgraph (B1) — engine-free.

The whole gate chain runs with an injected in-memory ledger and a fixed ``now``, so
per-transaction / daily-total / daily-count / structuring / store-down all decide with
no disk, no clock, no console. Protects the guarantee: the deposit is authorised ONLY
when every gate is clean; any doubt withholds approval (fail closed).
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.compliance_subgraph import (  # noqa: E402
    VelocityPolicy,
    build_compliance_graph,
    verify_compliance_inputs,
)
from winin_worker.posting_ledger import InMemoryPostingLedger, LedgerEntry  # noqa: E402

NOW = 1_000_000.0
POLICY = VelocityPolicy(
    per_txn_max=2_500.0, daily_total_max=5_000.0, daily_count_max=10,
    window_seconds=86_400.0, structuring_window_seconds=3_600.0,
    structuring_near_cap_frac=0.8, structuring_min_count=3,
)


class BoomLedger:
    """Store that fails every read — models a down/corrupt ledger."""
    def sum_and_count(self, *a, **k):
        raise RuntimeError("store offline")


def _ledger(entries=()):
    return InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key=f"h{i}", customer_id="+15551230000",
                         amount=amt, ts=ts)
        for i, (amt, ts) in enumerate(entries)
    ])


def _state(amount, ledger=None, **over):
    st = {
        "customer_id": "+15551230000", "phone": "+15551230000",
        "customer_name": "Test Customer", "amount": amount,
        "value_date": "07/05/2026", "idempotency_key": "req-abc",
        "policy": POLICY, "ledger": ledger if ledger is not None else _ledger(),
        "now": NOW,
    }
    st.update(over)
    return st


def run(amount, ledger=None, **over):
    return build_compliance_graph().invoke(_state(amount, ledger, **over))


# ─── entry gate ───────────────────────────────────────────────────────────────


def test_entry_gate_blocks_bad_inputs():
    assert "invalid amount" in verify_compliance_inputs(_state(0)).get("error", "")
    assert "identity" in verify_compliance_inputs(
        _state(100, customer_id=None, phone=None, customer_name=None)).get("error", "")
    assert "idempotency_key" in verify_compliance_inputs(
        _state(100, idempotency_key="")).get("error", "")


# ─── happy path ───────────────────────────────────────────────────────────────


def test_clean_deposit_is_approved():
    out = run(130.0)
    assert out["approved"] is True
    assert out.get("error") is None and out.get("block_reason") is None
    assert out["amount_cents"] == 13000


def test_within_limits_with_prior_history_approved():
    # prior 1000 today, this 500 → 1500 <= 5000, count 2 <= 10
    out = run(500.0, ledger=_ledger([(1000.0, NOW - 3_000)]))
    assert out["approved"] is True


# ─── caps fail closed ─────────────────────────────────────────────────────────


def test_per_transaction_cap_blocks():
    out = run(3_000.0)                       # > 2500
    assert out["approved"] is False
    assert "per-transaction cap" in out["block_reason"]


def test_daily_total_cap_blocks():
    # prior 4900 today + 200 = 5100 > 5000
    out = run(200.0, ledger=_ledger([(2_450.0, NOW - 100), (2_450.0, NOW - 200)]))
    assert out["approved"] is False
    assert "daily total" in out["block_reason"]


def test_daily_count_cap_blocks():
    prior = [(10.0, NOW - i * 60) for i in range(10)]   # 10 prior small deposits
    out = run(10.0, ledger=_ledger(prior))
    assert out["approved"] is False
    assert "count" in out["block_reason"]


def test_structuring_pattern_blocks():
    # Isolate the structuring gate from the total/count gates (3 near-cap deposits
    # necessarily exceed the default daily total, which would shadow it): raise those
    # caps so ONLY the near-cap-burst pattern can trip.
    loose = VelocityPolicy(
        per_txn_max=2_500.0, daily_total_max=1_000_000.0, daily_count_max=1_000,
        window_seconds=86_400.0, structuring_window_seconds=3_600.0,
        structuring_near_cap_frac=0.8, structuring_min_count=3,
    )
    # two prior near-cap (>=2000) deposits within the hour + this near-cap one = 3
    prior = [(2_100.0, NOW - 600), (2_100.0, NOW - 1_200)]
    out = run(2_100.0, ledger=_ledger(prior), policy=loose)
    assert out["approved"] is False
    assert "structuring" in out["block_reason"]


def test_below_near_cap_is_not_structuring():
    # three small deposits in the hour — under the near-cap floor → not structuring
    prior = [(100.0, NOW - 600), (100.0, NOW - 1_200)]
    out = run(100.0, ledger=_ledger(prior))
    assert out["approved"] is True


# ─── store down → fail closed ─────────────────────────────────────────────────


def test_ledger_unavailable_fails_closed():
    out = run(130.0, ledger=BoomLedger())
    assert out["approved"] is False
    assert "unavailable" in out["block_reason"] and "failing closed" in out["error"]
