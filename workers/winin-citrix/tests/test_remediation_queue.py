"""Tests for the durable remediation queue + terminal-state classification (B3).

Two layers: the store (idempotent enqueue, severity ordering, resolve) on both the real
SQLite and the in-memory fake, and the PURE classifier that maps an orchestrator's
terminal state to the remediation items its money-risk warrants (benign → none).
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

import pytest  # noqa: E402

from winin_worker.remediation_queue import (  # noqa: E402
    InMemoryRemediationQueue,
    RemediationItem,
    SEV_HIGH,
    SEV_LOW,
    SEV_MEDIUM,
    SqliteRemediationQueue,
    classify_remediation,
)

NOW = 1_000_000.0
STORES = [lambda: InMemoryRemediationQueue(), lambda: SqliteRemediationQueue(":memory:")]


def _item(key="k1", kind="deposit_unverified", sev=SEV_HIGH, **over):
    return RemediationItem.make(idempotency_key=key, kind=kind, severity=sev,
                                ts=NOW, **over)


# ─── store ─────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("make_q", STORES)
def test_enqueue_is_idempotent_per_key_kind(make_q):
    q = make_q()
    assert q.enqueue(_item(detail="first")) is True
    assert q.enqueue(_item(detail="retry")) is False       # same (key,kind) still open
    assert len(q.open_items()) == 1


@pytest.mark.parametrize("make_q", STORES)
def test_distinct_kinds_are_distinct_items(make_q):
    q = make_q()
    q.enqueue(_item(kind="deposit_unverified"))
    q.enqueue(_item(kind="voucher_failed", sev=SEV_LOW))
    assert len(q.open_items()) == 2


@pytest.mark.parametrize("make_q", STORES)
def test_open_items_sorted_high_severity_first(make_q):
    q = make_q()
    q.enqueue(_item(key="a", kind="voucher_failed", sev=SEV_LOW))
    q.enqueue(_item(key="b", kind="posting_record_failed", sev=SEV_MEDIUM))
    q.enqueue(_item(key="c", kind="deposit_unverified", sev=SEV_HIGH))
    assert [it.severity for it in q.open_items()] == [SEV_HIGH, SEV_MEDIUM, SEV_LOW]


@pytest.mark.parametrize("make_q", STORES)
def test_resolve_closes_and_allows_reopen(make_q):
    q = make_q()
    q.enqueue(_item())
    assert q.resolve("k1", "deposit_unverified") is True
    assert q.open_items() == []
    assert q.resolve("k1", "deposit_unverified") is False   # already resolved
    assert q.enqueue(_item(detail="recurred")) is True      # can re-open after resolve


def test_item_requires_key_and_kind():
    with pytest.raises(ValueError):
        RemediationItem.make(idempotency_key="", kind="k", severity=SEV_HIGH, ts=NOW)
    with pytest.raises(ValueError):
        RemediationItem.make(idempotency_key="k", kind="", severity=SEV_HIGH, ts=NOW)


def test_amount_stored_as_cents():
    assert _item(amount=130.0).amount_cents == 13000
    assert _item(amount=None).amount_cents is None


# ─── classification (pure) ──────────────────────────────────────────────────────


def _terminal(**over):
    st = {"idempotency_key": "req-1", "phone": "5551234567", "amount": 130.0}
    st.update(over)
    return st


def test_clean_success_classifies_nothing():
    st = _terminal(deposit_submitted=True, posting_recorded=True,
                   deposit_result={"submitted": True, "effect_verified": True,
                                   "ledger_ref": "JO-1"})
    assert classify_remediation(st, NOW) == []


def test_safe_replay_classifies_nothing():
    st = _terminal(deposit_duplicate=True, deposit_submitted=True,
                   deposit_result={"submitted": True, "effect_verified": True,
                                   "duplicate": True, "ledger_ref": "JO-P"})
    assert classify_remediation(st, NOW) == []


def test_pre_money_abort_classifies_nothing():
    st = _terminal(error="search: customer not found")   # no deposit submitted
    assert classify_remediation(st, NOW) == []


def test_unverified_deposit_is_high_severity():
    st = _terminal(deposit_submitted=True,
                   error="deposit unverified; reconcile failed: history unreadable",
                   deposit_result={"submitted": True,
                                   "error": "effect UNVERIFIED: unreadable"})
    items = classify_remediation(st, NOW)
    assert len(items) == 1
    assert items[0].kind == "deposit_unverified" and items[0].severity == SEV_HIGH
    assert items[0].amount_cents == 13000 and items[0].idempotency_key == "req-1"


def test_balance_drift_is_high_severity_distinct_kind():
    st = _terminal(deposit_submitted=True,
                   deposit_result={"submitted": True,
                                   "error": "balance drift: delta=100 expected=130"})
    items = classify_remediation(st, NOW)
    assert [i.kind for i in items] == ["balance_drift"]
    assert items[0].severity == SEV_HIGH


def test_committed_but_record_failed_is_medium():
    st = _terminal(deposit_submitted=True, posting_recorded=False,
                   deposit_result={"submitted": True, "effect_verified": True,
                                   "ledger_ref": "JO-9"})
    items = classify_remediation(st, NOW)
    assert [i.kind for i in items] == ["posting_record_failed"]
    assert items[0].severity == SEV_MEDIUM


def test_voucher_failed_after_commit_is_low_and_can_coexist():
    st = _terminal(deposit_submitted=True, posting_recorded=True,
                   deposit_result={"submitted": True, "effect_verified": True,
                                   "ledger_ref": "JO-9"},
                   voucher_result={"error": "voucher cap exceeded"})
    items = classify_remediation(st, NOW)
    assert [i.kind for i in items] == ["voucher_failed"]
    assert items[0].severity == SEV_LOW


def test_no_key_classifies_nothing():
    assert classify_remediation({"deposit_submitted": True}, NOW) == []
