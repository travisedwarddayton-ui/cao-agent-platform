"""Forward per-deposit reconciliation (D1) — offline node/flow tests.

Engine-free: all effects (IWCS read, ledger store, email store) go through
injected fakes, so these run without langgraph, lancedb, or a live session.
Covers tasks 3 (in_progress), 4 (match), 5 (finished+flip), 6 (outstanding),
7 (idempotency) and fail-closed behavior.
"""
from winin_worker.iwcs_ledger_store import parse_clock_positions
from winin_worker.reconcile_subgraph import (
    guard_idempotency, targeted_read, select_and_mark, finalize, select_match,
)


# ─── fakes ────────────────────────────────────────────────────────────────────

class FakeReader:
    def __init__(self, rows): self.rows = rows; self.calls = []
    def read_deposits(self, phone): self.calls.append(phone); return list(self.rows)


class FakeStore:
    def __init__(self): self.calls = []          # [(row_keys_tuple, state), ...]
    def set_reconciled(self, rks, state): self.calls.append((tuple(rks), state)); return len(rks)


class FakeEmail:
    def __init__(self, already=False): self.already = already; self.flipped = []
    def is_reconciled(self, mid): return self.already
    def mark_reconciled(self, mid, ref): self.flipped.append((mid, ref))


def _run(state):
    for fn in (guard_idempotency, targeted_read, select_and_mark, finalize):
        state = fn(state)
    return state


def _base(**kw):
    s = dict(message_id="m1", phone="7871234567", amount_cents=2000, ath_clock=None,
             reader=FakeReader([]), store=FakeStore(), email_store=FakeEmail())
    s.update(kw)
    return s


def _clock(s):
    return next(iter(parse_clock_positions(s)))


# ─── select_match (task 4) ────────────────────────────────────────────────────

def test_match_exact_amount_single():
    c = [{"row_key": "A:1", "credit_cents": 2000, "description": "ath movil 5:26pm"}]
    assert select_match(c, 2000, None)["row_key"] == "A:1"


def test_match_no_amount_returns_none():
    c = [{"row_key": "A:1", "credit_cents": 1500, "description": ""}]
    assert select_match(c, 2000, None) is None


def test_match_same_amount_time_picks_the_right_one():
    c = [{"row_key": "A:1", "credit_cents": 2000, "description": "ath movil 12:11 pm"},
         {"row_key": "A:2", "credit_cents": 2000, "description": "ath movil 4:38 pm"}]
    assert select_match(c, 2000, _clock("4:38 pm"))["row_key"] == "A:2"


def test_match_time_rejects_confidently_different():
    c = [{"row_key": "A:1", "credit_cents": 2000, "description": "ath movil 12:11 pm"}]
    assert select_match(c, 2000, _clock("4:38 pm")) is None


def test_match_unreadable_time_is_kept():
    # no readable note time -> still a candidate (conservative)
    c = [{"row_key": "A:1", "credit_cents": 2000, "description": "REVIEW"}]
    assert select_match(c, 2000, _clock("4:38 pm"))["row_key"] == "A:1"


# ─── full flow ────────────────────────────────────────────────────────────────

def test_reconciled_happy_path_marks_and_flips():
    r = FakeReader([{"row_key": "A:1", "transaction_id": 1, "credit_cents": 2000,
                     "description": "ath 5:26pm"}])
    st, es = FakeStore(), FakeEmail()
    out = _run(_base(reader=r, store=st, email_store=es))
    assert out["outcome"] == "reconciled"
    assert out["picked_row_key"] == "A:1"
    # task 3 then task 5: in_progress THEN finished on the same row, in order
    assert st.calls == [(("A:1",), "in_progress"), (("A:1",), "finished")]
    assert es.flipped == [("m1", "A:1")]           # task 5: email queue item drained


def test_outstanding_when_no_matching_credit():
    r = FakeReader([{"row_key": "A:1", "credit_cents": 1500, "description": ""}])  # wrong amount
    st, es = FakeStore(), FakeEmail()
    out = _run(_base(reader=r, store=st, email_store=es))
    assert out["outcome"] == "outstanding"          # task 6
    assert out["picked_row_key"] is None
    assert st.calls == []                            # nothing marked in_progress
    assert es.flipped == []                          # email stays queued


def test_idempotent_skips_already_reconciled():
    r = FakeReader([{"row_key": "A:1", "credit_cents": 2000}])
    st, es = FakeStore(), FakeEmail(already=True)
    out = _run(_base(reader=r, store=st, email_store=es))
    assert out["outcome"] == "already"              # task 7
    assert r.calls == []                             # never even read IWCS
    assert st.calls == [] and es.flipped == []


def test_fail_closed_without_reader():
    out = _run(_base(reader=None))
    assert out["outcome"] == "error"
    assert "no IWCS reader" in out["error"]


def test_fail_closed_on_reader_error():
    class Boom:
        def read_deposits(self, p): raise RuntimeError("session dead")
    out = _run(_base(reader=Boom()))
    assert out["outcome"] == "error"
    assert "session dead" in out["error"]


def test_compiled_langgraph_runs_end_to_end():
    """Task 8: the actual compiled LangGraph (not the node chain) reconciles a
    deposit end-to-end. Skips if langgraph isn't installed in this env."""
    import pytest
    pytest.importorskip("langgraph")
    from winin_worker.reconcile_subgraph import build_reconcile_graph
    g = build_reconcile_graph()
    r = FakeReader([{"row_key": "A:1", "credit_cents": 2000, "description": "ath 5:26pm"}])
    st, es = FakeStore(), FakeEmail()
    out = g.invoke({"message_id": "m1", "phone": "7871111111", "amount_cents": 2000,
                    "ath_clock": None, "reader": r, "store": st, "email_store": es})
    assert out["outcome"] == "reconciled"
    assert es.flipped == [("m1", "A:1")]
    assert (("A:1",), "finished") in st.calls


def test_email_flip_failure_is_surfaced_not_swallowed():
    # ledger row finished but the email flip fails -> must NOT claim a clean reconcile
    class BoomEmail(FakeEmail):
        def mark_reconciled(self, mid, ref): raise RuntimeError("mongo down")
    r = FakeReader([{"row_key": "A:1", "credit_cents": 2000, "description": "ath 5:26pm"}])
    st = FakeStore()
    out = _run(_base(reader=r, store=st, email_store=BoomEmail()))
    assert out["outcome"] == "error"
    assert "email flip failed" in out["error"]
    assert (("A:1",), "finished") in st.calls        # row was set finished before the flip
