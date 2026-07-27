"""Forward-reconcile RUNNER (D1 tasks 1, 7-runner, 8) — offline tests with fakes.
Langgraph-free: reconcile_queue defaults to the node-chain invoker."""
from winin_worker.reconcile_run import (
    ath_clock_from_received, email_to_item, build_queue, reconcile_queue,
    drain_full_queue, mirror_reconcile,
)


class FakeEmailStore:
    def __init__(self, rows, reconciled=None, claimed=None):
        self.rows = rows
        self.reconciled = set(reconciled or [])
        self.flipped = []
        self.list_calls = 0
        self._preclaimed = set(claimed or [])   # refs already linked before this run
    def list_outstanding(self, limit=None, since_iso=None, until_iso=None):
        self.list_calls += 1
        r = [x for x in self.rows if x["message_id"] not in self.reconciled]
        r.sort(key=lambda x: str(x.get("received_at") or ""))   # FIFO, like the real store
        return r[:limit] if limit else r
    def is_reconciled(self, mid):
        return mid in self.reconciled
    def mark_reconciled(self, mid, ref):
        self.flipped.append((mid, ref)); self.reconciled.add(mid)
    def claimed_refs(self, since_iso=None, until_iso=None):
        return set(self._preclaimed) | {ref for (_mid, ref) in self.flipped}


class FakeLedger:
    """Mirror stand-in: per-phone credit rows + set_reconciled capture."""
    def __init__(self, by_phone):
        self.by_phone = by_phone            # {phone: [credit_row, ...]}
        self.finished = []
    def ledger_for(self, phone=None, account=None, limit=500):
        return [dict(r) for r in self.by_phone.get(phone, [])]
    def set_reconciled(self, row_keys, state):
        self.finished.append((tuple(row_keys), state)); return len(row_keys)


def _credit(row_key, cents, *, reference="top-up", desc="", state="false"):
    # desc empty => unreadable time => amount-only match (select_match keeps it)
    return {"row_key": row_key, "reference": reference, "credit_cents": cents,
            "description": desc, "is_reconciled": state}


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


# ─── full-queue drain (drain_full_queue) ─────────────────────────────────────

def test_email_to_item_carries_received_at():
    it = email_to_item(_row("m1", "7871111111", 20, "2026-07-25T20:00:00Z"))
    assert it["received_at"] == "2026-07-25T20:00:00Z"       # needed for the aged guard


def test_drain_processes_the_full_queue_across_many_chunks():
    # 60 outstanding, chunk 25 -> a single legacy pass would clear only 25; the drain
    # must clear all 60. Each 'invoke' reconciles (flips the email) so it leaves the set.
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(60)]
    es = FakeEmailStore(rows)
    def invoke(item):
        es.mark_reconciled(item["message_id"], "R")
        return {"outcome": "reconciled"}
    summary, _ = drain_full_queue(es, invoke, chunk=25)
    assert summary["total"] == 60 and summary["reconciled"] == 60
    assert summary["rounds"] == 3                            # 25 + 25 + 10
    assert es.reconciled == {f"m{i}" for i in range(60)}


def test_drain_attempts_held_items_once_and_terminates():
    # THE correctness property: held items keep reconciled==false and keep reappearing
    # in list_outstanding, but the seen-set stops them re-looping — no infinite loop.
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(3)]
    es = FakeEmailStore(rows)
    seen_ids = []
    def invoke(item):
        seen_ids.append(item["message_id"])                 # never flips -> stays outstanding
        return {"outcome": "needs_review"}
    summary, _ = drain_full_queue(es, invoke, chunk=25)
    assert summary["total"] == 3 and summary["needs_review"] == 3
    assert sorted(seen_ids) == ["m0", "m1", "m2"]            # each attempted exactly once
    assert es.list_calls <= 3                                # bounded fetches, loop ended


def test_drain_stops_after_consecutive_session_errors():
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(10)]
    es = FakeEmailStore(rows)
    def invoke(item):
        raise RuntimeError("session dead")
    summary, _ = drain_full_queue(es, invoke, chunk=25, stop_after_session_errors=3)
    assert summary["stopped_early"] and summary["stop_reason"] == "session_errors"
    assert summary["error"] == 3 and summary["total"] == 3   # stopped at 3, not all 10


def test_drain_respects_max_items_cap():
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(60)]
    es = FakeEmailStore(rows)
    def invoke(item):
        es.mark_reconciled(item["message_id"], "R")
        return {"outcome": "reconciled"}
    summary, _ = drain_full_queue(es, invoke, chunk=25, max_items=25)
    assert summary["total"] == 25
    assert summary["stopped_early"] and summary["stop_reason"] == "max_items"


def test_drain_respects_wall_clock_budget():
    # fake clock: t0=0, first round-check=10 (<50, proceed), next check=100 (>=50, stop).
    ticks = iter([0, 10, 100, 100, 100])
    clock = lambda: next(ticks)
    rows = [_row(f"m{i}", "7871111111", 20) for i in range(60)]
    es = FakeEmailStore(rows)
    def invoke(item):
        es.mark_reconciled(item["message_id"], "R")
        return {"outcome": "reconciled"}
    summary, _ = drain_full_queue(es, invoke, chunk=25, max_seconds=50, clock=clock)
    assert summary["total"] == 25                            # one round done, then budget hit
    assert summary["stopped_early"] and summary["stop_reason"] == "max_seconds"


# ─── mirror_reconcile: fast, deterministic, FIFO, 1:1 single-link ─────────────

def test_mirror_reconcile_links_already_credited_no_ui():
    # an outstanding email whose deposit is already a credit in the mirror -> linked,
    # NO IWCS driving (only the ledger store is read).
    es = FakeEmailStore([_row("m1", "7873682380", 5.00)])
    led = FakeLedger({"7873682380": [_credit("rk-5", 500, state="false")]})
    summary, _ = mirror_reconcile(es, led)
    assert summary == {"total": 1, "reconciled": 1, "outstanding": 0}
    assert es.flipped == [("m1", "rk-5")]                    # linked by row_key
    assert led.finished == [(("rk-5",), "finished")]         # ledger 'Done' set too


def test_mirror_reconcile_is_one_to_one_two_requests_one_credit():
    # two $5 requests, ONE $5 credit -> the OLDER claims it, the newer stays outstanding.
    es = FakeEmailStore([_row("m_old", "7873682380", 5.00, "2026-07-26T14:00:00Z"),
                         _row("m_new", "7873682380", 5.00, "2026-07-26T20:00:00Z")])
    led = FakeLedger({"7873682380": [_credit("rk-5", 500)]})
    summary, _ = mirror_reconcile(es, led)
    assert summary["reconciled"] == 1 and summary["outstanding"] == 1
    assert es.flipped == [("m_old", "rk-5")]                 # FIFO: oldest claimed the single credit


def test_mirror_reconcile_uses_row_key_not_nonunique_reference():
    # THE bug fix: both credits carry the generic reference "top-up"; two $5 requests
    # must each claim a DISTINCT credit by row_key (not be collapsed by "top-up").
    es = FakeEmailStore([_row("m1", "7873682380", 5.00, "2026-07-26T14:00:00Z"),
                         _row("m2", "7873682380", 5.00, "2026-07-26T15:00:00Z")])
    led = FakeLedger({"7873682380": [_credit("rk-a", 500, reference="top-up"),
                                     _credit("rk-b", 500, reference="top-up")]})
    summary, _ = mirror_reconcile(es, led)
    assert summary["reconciled"] == 2 and summary["outstanding"] == 0
    assert es.flipped == [("m1", "rk-a"), ("m2", "rk-b")]    # distinct credits, 1:1 by row_key


def test_mirror_reconcile_no_matching_credit_stays_outstanding():
    es = FakeEmailStore([_row("m1", "7873682380", 99.00)])
    led = FakeLedger({"7873682380": [_credit("rk-5", 500)]})   # only a $5 credit
    summary, _ = mirror_reconcile(es, led)
    assert summary == {"total": 1, "reconciled": 0, "outstanding": 1}
    assert es.flipped == []


def test_mirror_reconcile_preclaimed_credit_excluded():
    # a credit already linked by another reconciled email (row_key in claimed_refs)
    # is unavailable -> the request stays outstanding (never double-claim).
    es = FakeEmailStore([_row("m1", "7873682380", 5.00)], claimed={"rk-5"})
    led = FakeLedger({"7873682380": [_credit("rk-5", 500, state="finished")]})
    summary, _ = mirror_reconcile(es, led)
    assert summary["reconciled"] == 0 and summary["outstanding"] == 1
    assert es.flipped == []
