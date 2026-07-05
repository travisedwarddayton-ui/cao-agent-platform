"""Tests for the durable posting ledger (B1 substrate) — dedup + velocity source.

Covers the money-safety invariants both gates lean on: integer-cents (no float drift),
idempotent record (same key twice = one row), and windowed sum/count. Runs the real
SQLite store on an in-memory DB plus the in-memory fake — both must agree.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

import pytest  # noqa: E402

from winin_worker.posting_ledger import (  # noqa: E402
    InMemoryPostingLedger,
    LedgerEntry,
    SqlitePostingLedger,
    _to_cents,
)

STORES = [
    lambda: InMemoryPostingLedger(),
    lambda: SqlitePostingLedger(":memory:"),
]


def _entry(key, cid, amount, ts, **over):
    return LedgerEntry.make(idempotency_key=key, customer_id=cid, amount=amount, ts=ts, **over)


# ─── money → cents ────────────────────────────────────────────────────────────


def test_to_cents_rounds_half_up_no_float_drift():
    assert _to_cents(130.0) == 13000
    assert _to_cents(2.675) == 268        # naive round(x*100) would give 267
    assert _to_cents(0.1 + 0.2) == 30     # 0.30000000000000004
    assert _to_cents(-5.55) == -555


def test_entry_requires_key_and_customer():
    with pytest.raises(ValueError):
        LedgerEntry.make(idempotency_key="", customer_id="c", amount=1, ts=0)
    with pytest.raises(ValueError):
        LedgerEntry.make(idempotency_key="k", customer_id="", amount=1, ts=0)


# ─── record idempotency ───────────────────────────────────────────────────────


@pytest.mark.parametrize("make_store", STORES)
def test_record_is_idempotent_on_key(make_store):
    store = make_store()
    assert store.record(_entry("idem-1", "cust-A", 130.0, ts=1000.0)) is True
    # same key, even with a different amount, must NOT create a second row
    assert store.record(_entry("idem-1", "cust-A", 999.0, ts=1001.0)) is False
    total, count = store.sum_and_count("cust-A", since_ts=0.0)
    assert count == 1 and total == 13000        # first write wins, no double count


@pytest.mark.parametrize("make_store", STORES)
def test_find_by_key_returns_prior(make_store):
    store = make_store()
    store.record(_entry("idem-9", "cust-B", 50.0, ts=5.0, ledger_ref="JO-1"))
    got = store.find_by_key("idem-9")
    assert got is not None and got.ledger_ref == "JO-1" and got.amount_cents == 5000
    assert store.find_by_key("nope") is None


# ─── windowed sum / count ─────────────────────────────────────────────────────


@pytest.mark.parametrize("make_store", STORES)
def test_sum_and_count_respects_window_and_customer(make_store):
    store = make_store()
    now = 1_000_000.0
    store.record(_entry("k1", "cust-A", 100.0, ts=now - 10))       # in window
    store.record(_entry("k2", "cust-A", 200.0, ts=now - 100))      # in window
    store.record(_entry("k3", "cust-A", 400.0, ts=now - 90_000))   # OUT (>1 day)
    store.record(_entry("k4", "cust-B", 999.0, ts=now - 10))       # other customer
    total, count = store.sum_and_count("cust-A", since_ts=now - 86_400)
    assert count == 2 and total == 30000          # 100 + 200, other customer/old excluded


# ─── B4: pending intent → promote ──────────────────────────────────────────────


@pytest.mark.parametrize("make_store", STORES)
def test_promote_pending_to_committed(make_store):
    from winin_worker.posting_ledger import STATUS_COMMITTED, STATUS_PENDING
    store = make_store()
    store.record(_entry("k-p", "cust-A", 130.0, ts=10.0, status=STATUS_PENDING))
    # pending is excluded from the committed velocity sum
    assert store.sum_and_count("cust-A", since_ts=0.0) == (0, 0)
    assert store.promote("k-p", ledger_ref="JO-55") is True
    got = store.find_by_key("k-p")
    assert got.status == STATUS_COMMITTED and got.ledger_ref == "JO-55"
    # now it counts toward velocity
    assert store.sum_and_count("cust-A", since_ts=0.0) == (13000, 1)


@pytest.mark.parametrize("make_store", STORES)
def test_promote_is_noop_when_no_pending(make_store):
    store = make_store()
    assert store.promote("missing", ledger_ref="X") is False
    store.record(_entry("k-c", "cust-A", 50.0, ts=1.0, ledger_ref="JO-1"))  # committed
    assert store.promote("k-c", ledger_ref="JO-2") is False       # already committed
    assert store.find_by_key("k-c").ledger_ref == "JO-1"          # unchanged


# ─── concurrency: exactly one writer wins the idempotency claim ───────────────


def test_concurrent_record_same_key_exactly_one_wins():
    """N threads racing to record the SAME key on one durable ledger: the PRIMARY-KEY
    INSERT-OR-IGNORE (under the store lock) admits exactly one — this is the mutex the
    orchestrator's claim guard relies on."""
    import threading
    store = SqlitePostingLedger(":memory:")
    results, lock = [], threading.Lock()
    barrier = threading.Barrier(8)

    def worker(i):
        barrier.wait()                       # maximise contention
        won = store.record(_entry("dup", "cust-A", 130.0, ts=float(i + 1)))
        with lock:
            results.append(won)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert sum(results) == 1                  # exactly one True
    total, count = store.sum_and_count("cust-A", since_ts=0.0)
    assert count == 1                         # and exactly one row landed
