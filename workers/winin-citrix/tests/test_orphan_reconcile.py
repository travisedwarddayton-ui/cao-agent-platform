"""Tests for orphaned-claim enumeration + classification (gap #2 foundation).

Money-safe by contract: list_pending is read-only, classify() only labels by age and never
mutates. Resolution (promote/release against IWCS truth) is VPN-gated and intentionally NOT
here — these tests assert that the enumeration/classification is correct and side-effect free.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker import orphan_reconcile as orph  # noqa: E402
from winin_worker.posting_ledger import (  # noqa: E402
    STATUS_COMMITTED,
    STATUS_PENDING,
    InMemoryPostingLedger,
    LedgerEntry,
    SqlitePostingLedger,
)

PHONE = "7875551234"


def _pending(key, ts, cid=PHONE, amount=130.0):
    return LedgerEntry.make(idempotency_key=key, customer_id=cid, amount=amount,
                            ts=ts, status=STATUS_PENDING)


def _committed(key, ts, ref="JO-1"):
    return LedgerEntry.make(idempotency_key=key, customer_id=PHONE, amount=130.0,
                            ts=ts, ledger_ref=ref, status=STATUS_COMMITTED)


# ─── list_pending (both store impls) ────────────────────────────────────────


def test_list_pending_returns_only_pending_oldest_first():
    for store in (InMemoryPostingLedger(), SqlitePostingLedger(":memory:")):
        store.record(_committed("c", ts=50.0))     # committed must never appear
        store.record(_pending("p2", ts=200.0))
        store.record(_pending("p1", ts=100.0))
        rows = store.list_pending()
        assert [r.idempotency_key for r in rows] == ["p1", "p2"]   # oldest first
        assert all(r.status == STATUS_PENDING for r in rows)


def test_list_pending_older_than_filters_by_ts():
    for store in (InMemoryPostingLedger(), SqlitePostingLedger(":memory:")):
        store.record(_pending("old", ts=100.0))
        store.record(_pending("new", ts=1000.0))
        rows = store.list_pending(older_than=500.0)
        assert [r.idempotency_key for r in rows] == ["old"]


def test_list_pending_empty_when_none_pending():
    store = InMemoryPostingLedger()
    store.record(_committed("c", ts=1.0))
    assert store.list_pending() == []


def test_list_pending_does_not_mutate():
    store = SqlitePostingLedger(":memory:")
    store.record(_pending("p", ts=100.0))
    store.list_pending()
    store.list_pending(older_than=0.0)
    assert store.find_by_key("p").status == STATUS_PENDING   # still pending, untouched


# ─── classify() ─────────────────────────────────────────────────────────────


def test_classify_labels_fresh_vs_stale_at_the_boundary():
    now = 10_000.0
    entries = [
        _pending("young", ts=now - 100.0),                    # age 100s → fresh
        _pending("edge",  ts=now - orph.DEFAULT_STALE_AFTER_S),  # age == ceiling → stale
        _pending("old",   ts=now - 5_000.0),                  # age 5000s → stale
    ]
    by_key = {r["idempotency_key"]: r for r in orph.classify(entries, now)}
    assert by_key["young"]["severity"] == orph.FRESH
    assert by_key["edge"]["severity"] == orph.STALE     # >= is stale (fail toward surfacing)
    assert by_key["old"]["severity"] == orph.STALE


def test_classify_sorts_stalest_first_and_reports_fields():
    now = 10_000.0
    entries = [
        _pending("a", ts=now - 100.0, amount=10.0),
        _pending("b", ts=now - 8_000.0, amount=20.0),
    ]
    rows = orph.classify(entries, now)
    assert [r["idempotency_key"] for r in rows] == ["b", "a"]   # stalest first
    assert rows[0]["amount_cents"] == 2000
    assert rows[0]["age_s"] == 8_000.0
    assert rows[1]["customer_id"] == PHONE


def test_classify_custom_ceiling():
    now = 1_000.0
    entries = [_pending("x", ts=now - 60.0)]                    # age 60s
    assert orph.classify(entries, now, stale_after_s=30.0)[0]["severity"] == orph.STALE
    assert orph.classify(entries, now, stale_after_s=120.0)[0]["severity"] == orph.FRESH


def test_stale_only_is_the_reconcile_worklist():
    now = 10_000.0
    entries = [
        _pending("fresh", ts=now - 10.0),
        _pending("orphan", ts=now - 9_000.0),
    ]
    work = orph.stale_only(entries, now)
    assert [r["idempotency_key"] for r in work] == ["orphan"]


def test_classify_empty_is_empty():
    assert orph.classify([], now=1.0) == []


def test_end_to_end_list_then_classify_finds_the_orphan():
    now = 10_000.0
    store = SqlitePostingLedger(":memory:")
    store.record(_committed("done", ts=now - 9_999.0))          # committed — never surfaced
    store.record(_pending("inflight", ts=now - 30.0))           # fresh — leave alone
    store.record(_pending("orphaned", ts=now - 3_600.0))        # 1h old — stale
    work = orph.stale_only(store.list_pending(), now)
    assert [r["idempotency_key"] for r in work] == ["orphaned"]
