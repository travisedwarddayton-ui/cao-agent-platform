"""Forward-reconcile RUNNER (D1 tasks 1, 7-runner, 8) — offline tests with fakes.
Langgraph-free: reconcile_queue defaults to the node-chain invoker."""
from winin_worker.reconcile_run import (
    ath_clock_from_received, email_to_item, build_queue, reconcile_queue,
)


class FakeEmailStore:
    def __init__(self, rows, reconciled=None):
        self.rows = rows
        self.reconciled = set(reconciled or [])
        self.flipped = []
    def list_outstanding(self, limit=None):
        r = [x for x in self.rows if x["message_id"] not in self.reconciled]
        return r[:limit] if limit else r
    def is_reconciled(self, mid):
        return mid in self.reconciled
    def mark_reconciled(self, mid, ref):
        self.flipped.append((mid, ref)); self.reconciled.add(mid)


class FakeReader:
    def __init__(self, by_phone): self.by_phone = by_phone; self.calls = []
    def read_deposits(self, phone): self.calls.append(phone); return list(self.by_phone.get(phone, []))


class FakeStore:
    def __init__(self): self.calls = []
    def set_reconciled(self, rks, state): self.calls.append((tuple(rks), state)); return len(rks)


def _row(mid, phone, usd, when="2026-07-25T20:00:00Z"):
    return {"message_id": mid, "phone": phone, "amount_usd": usd, "received_at": when,
            "customer_name": "X"}


# ─── task 1 building blocks ────────────────────────────────────────────────────

def test_ath_clock_from_received_uses_pr_time():
    # 20:38 UTC -> 16:38 PR -> 4:38pm -> 12h clock (4*60+38)
    assert ath_clock_from_received("2026-07-25T20:38:00Z") == (16 % 12) * 60 + 38


def test_ath_clock_bad_input_is_none():
    assert ath_clock_from_received(None) is None
    assert ath_clock_from_received("nonsense") is None


def test_email_to_item_normalizes():
    it = email_to_item(_row("m1", "(787) 466-1915", 23.0, "2026-07-25T20:38:00Z"))
    assert it["message_id"] == "m1"
    assert it["phone"] == "7874661915"
    assert it["amount_cents"] == 2300
    assert it["ath_clock"] == (16 % 12) * 60 + 38


def test_build_queue_excludes_already_reconciled():
    rows = [_row("m1", "7871111111", 20), _row("m2", "7872222222", 30)]
    q = build_queue(FakeEmailStore(rows, reconciled={"m1"}))
    assert [i["message_id"] for i in q] == ["m2"]


# ─── task 8 draining ───────────────────────────────────────────────────────────

def test_reconcile_queue_drains_mixed():
    rows = [_row("m1", "7871111111", 20), _row("m2", "7872222222", 30)]
    es = FakeEmailStore(rows)
    reader = FakeReader({
        "7871111111": [{"row_key": "7871111111:1", "credit_cents": 2000, "description": ""}],
        "7872222222": [],   # nothing posted -> outstanding
    })
    st = FakeStore()
    summary, results = reconcile_queue(build_queue(es), reader, st, es)
    assert summary["total"] == 2
    assert summary["reconciled"] == 1 and summary["outstanding"] == 1
    assert es.flipped == [("m1", "7871111111:1")]                       # queue item drained
    assert st.calls == [(("7871111111:1",), "in_progress"),
                        (("7871111111:1",), "finished")]                # in_progress then finished


def test_reconcile_queue_idempotent_guard():
    rows = [_row("m1", "7871111111", 20)]
    es = FakeEmailStore(rows, reconciled={"m1"})       # got reconciled since the queue was built
    reader = FakeReader({"7871111111": [{"row_key": "7871111111:1", "credit_cents": 2000}]})
    st = FakeStore()
    q = [email_to_item(rows[0])]                        # force it into the queue
    summary, _ = reconcile_queue(q, reader, st, es)
    assert summary["already"] == 1
    assert reader.calls == []                           # guard short-circuits before any read


def test_reconcile_queue_stops_after_consecutive_session_errors():
    class Boom:
        def read_deposits(self, p): raise RuntimeError("session dead")
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(10)]
    es = FakeEmailStore(rows); st = FakeStore()
    summary, results = reconcile_queue(build_queue(es), Boom(), st, es, stop_after_session_errors=3)
    assert summary["stopped_early"] is True
    assert summary["error"] == 3 and summary["total"] == 3   # stopped at 3, not all 10


def test_reconcile_queue_isolates_a_single_error_and_continues():
    class Reader:
        def read_deposits(self, p):
            if p == "9999999999":
                raise RuntimeError("one bad customer")
            return [{"row_key": p + ":1", "credit_cents": 2000, "description": ""}]
    rows = [_row("m1", "7871111111", 20), _row("m2", "9999999999", 20), _row("m3", "7873333333", 20)]
    es = FakeEmailStore(rows); st = FakeStore()
    summary, _ = reconcile_queue(build_queue(es), Reader(), st, es, stop_after_session_errors=5)
    assert summary["total"] == 3
    assert summary["reconciled"] == 2 and summary["error"] == 1   # m2 errored; m1+m3 reconciled
