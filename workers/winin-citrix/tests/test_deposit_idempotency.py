"""Tests for executor-local /deposit idempotency (claim / settle) — dry-run friendly.

Pure functions over an injected ledger: no FastAPI, no Xvfb, no live session. Protects the
money-safety property the sidecar owns — never re-drive IWCS for a key it already executed,
never blind-retry an in-flight/crashed one, never echo a wrong outcome on a collision, and
free a clean no-op so a corrected retry works.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker import deposit_idempotency as idem  # noqa: E402
from winin_worker.posting_ledger import (  # noqa: E402
    STATUS_COMMITTED,
    STATUS_PENDING,
    InMemoryPostingLedger,
    LedgerEntry,
    SqlitePostingLedger,
)

PHONE = "7875551234"


def _committed(key, cid=PHONE, amount=130.0, ref="JO-1"):
    return LedgerEntry.make(idempotency_key=key, customer_id=cid, amount=amount,
                            ts=1.0, ledger_ref=ref, status=STATUS_COMMITTED)


def _pending(key, cid=PHONE, amount=130.0):
    return LedgerEntry.make(idempotency_key=key, customer_id=cid, amount=amount,
                            ts=1.0, status=STATUS_PENDING)


# ─── claim() ──────────────────────────────────────────────────────────────────


def test_claim_fresh_key_proceeds_and_writes_pending():
    lg = InMemoryPostingLedger()
    r = idem.claim(lg, "k1", PHONE, 130.0)
    assert r.outcome == idem.PROCEED and r.may_execute
    row = lg.find_by_key("k1")
    assert row is not None and row.status == STATUS_PENDING


def test_claim_committed_key_is_duplicate_echo_no_execute():
    lg = InMemoryPostingLedger([_committed("k1", ref="JO-77")])
    r = idem.claim(lg, "k1", PHONE, 130.0)
    assert r.outcome == idem.DUPLICATE and not r.may_execute
    assert r.ledger_ref == "JO-77"


def test_claim_pending_key_is_in_flight_refuse():
    lg = InMemoryPostingLedger([_pending("k1")])
    r = idem.claim(lg, "k1", PHONE, 130.0)
    assert r.outcome == idem.IN_FLIGHT and not r.may_execute


def test_claim_collision_different_customer():
    lg = InMemoryPostingLedger([_committed("k1", cid="7879990000")])
    r = idem.claim(lg, "k1", PHONE, 130.0)
    assert r.outcome == idem.COLLISION and not r.may_execute


def test_claim_collision_different_amount():
    lg = InMemoryPostingLedger([_committed("k1", amount=500.0)])
    r = idem.claim(lg, "k1", PHONE, 130.0)
    assert r.outcome == idem.COLLISION and not r.may_execute


def test_claim_concurrent_lost_race_refuses():
    class LostRace(InMemoryPostingLedger):
        def find_by_key(self, k): return None      # nothing at check time
        def record(self, e): return False          # someone inserted in the window
    r = idem.claim(LostRace(), "k1", PHONE, 130.0)
    assert r.outcome == idem.CONCURRENT and not r.may_execute


def test_claim_store_error_fails_closed():
    class Boom(InMemoryPostingLedger):
        def find_by_key(self, k): raise RuntimeError("db gone")
    r = idem.claim(Boom(), "k1", PHONE, 130.0)
    assert r.outcome == idem.STORE_ERROR and not r.may_execute


def test_claim_no_key_proceeds():
    assert idem.claim(InMemoryPostingLedger(), "", PHONE, 130.0).outcome == idem.PROCEED
    assert idem.claim(InMemoryPostingLedger(), None, PHONE, 130.0).outcome == idem.PROCEED


def test_claim_invalid_amount_fails_closed():
    assert idem.claim(InMemoryPostingLedger(), "k1", PHONE, None).outcome == idem.STORE_ERROR


# ─── settle() ─────────────────────────────────────────────────────────────────


def test_settle_success_promotes_to_committed():
    lg = InMemoryPostingLedger()
    idem.claim(lg, "k1", PHONE, 130.0)
    assert idem.settle(lg, "k1", submitted=True, error=None, ledger_ref="JO-9") == idem.PROMOTED
    row = lg.find_by_key("k1")
    assert row.status == STATUS_COMMITTED and row.ledger_ref == "JO-9"


def test_settle_not_submitted_releases_for_retry():
    lg = InMemoryPostingLedger()
    idem.claim(lg, "k1", PHONE, 130.0)
    assert idem.settle(lg, "k1", submitted=False, error="coords not calibrated",
                       ledger_ref=None) == idem.RELEASED
    assert lg.find_by_key("k1") is None                 # freed


def test_settle_unverified_keeps_pending():
    lg = InMemoryPostingLedger()
    idem.claim(lg, "k1", PHONE, 130.0)
    assert idem.settle(lg, "k1", submitted=True, error="effect UNVERIFIED",
                       ledger_ref=None) == idem.KEPT_PENDING
    assert lg.find_by_key("k1").status == STATUS_PENDING   # held — verify first


def test_settle_crash_keeps_pending():
    lg = InMemoryPostingLedger()
    idem.claim(lg, "k1", PHONE, 130.0)
    assert idem.settle(lg, "k1", submitted=False, error="boom",
                       ledger_ref=None, crashed=True) == idem.KEPT_PENDING
    assert lg.find_by_key("k1").status == STATUS_PENDING


# ─── end-to-end sequences ─────────────────────────────────────────────────────


def test_success_then_replay_is_deduped():
    lg = InMemoryPostingLedger()
    assert idem.claim(lg, "k", PHONE, 130.0).may_execute
    idem.settle(lg, "k", submitted=True, error=None, ledger_ref="JO-1")
    r2 = idem.claim(lg, "k", PHONE, 130.0)               # TS retried after lost response
    assert r2.outcome == idem.DUPLICATE and r2.ledger_ref == "JO-1" and not r2.may_execute


def test_clean_noop_then_retry_is_allowed():
    lg = InMemoryPostingLedger()
    assert idem.claim(lg, "k", PHONE, 130.0).may_execute
    idem.settle(lg, "k", submitted=False, error="IWCS not warm", ledger_ref=None)
    assert idem.claim(lg, "k", PHONE, 130.0).may_execute  # corrected retry proceeds


def test_unverified_then_retry_is_blocked():
    lg = InMemoryPostingLedger()
    assert idem.claim(lg, "k", PHONE, 130.0).may_execute
    idem.settle(lg, "k", submitted=True, error="effect UNVERIFIED", ledger_ref=None)
    assert idem.claim(lg, "k", PHONE, 130.0).outcome == idem.IN_FLIGHT  # never auto-retry


# ─── release_pending on the store (both impls) ────────────────────────────────


def test_release_pending_removes_only_pending():
    import pytest
    for store in (InMemoryPostingLedger(), SqlitePostingLedger(":memory:")):
        store.record(_pending("p"))
        store.record(_committed("c", ref="JO-C"))
        assert store.release_pending("p") is True
        assert store.find_by_key("p") is None
        assert store.release_pending("c") is False        # never deletes a committed row
        assert store.find_by_key("c").status == STATUS_COMMITTED
        _ = pytest  # noqa
