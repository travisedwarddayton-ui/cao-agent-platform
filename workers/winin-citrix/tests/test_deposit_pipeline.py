"""Unified deposit pipeline (sync + write) — offline unit + integration tests.

This is the graph that decides whether real money moves, so the tests are written
against the ways it must NOT: it must never post when the customer wasn't found,
when the deposit graph returns no journal ref, on a needs-review hold, or when
execute is off — and it must never flip the email 'reconciled' without a real
journal ref. All effects are injected fakes: no IWCS, no money.
"""
from datetime import datetime

from winin_worker.deposit_pipeline import (
    route_after_select, route_after_post, post_deposit, persist_posted,
    run_pipeline_once, build_deposit_pipeline, _in_write_window, _should_write,
)


# ─── L1: TIME is the mode selector (8PM-6AM PR write window) ──────────────────

def _at(h):
    return datetime(2026, 7, 26, h, 0)

def test_in_write_window_default_8pm_to_6am():
    assert _in_write_window(_at(21)) is True        # night: write
    assert _in_write_window(_at(3)) is True
    assert _in_write_window(_at(20)) is True         # start inclusive
    assert _in_write_window(_at(5)) is True
    assert _in_write_window(_at(6)) is False         # end exclusive -> sync
    assert _in_write_window(_at(9)) is False         # daytime: sync
    assert _in_write_window(_at(19)) is False

def test_should_write_requires_armed_AND_window(monkeypatch):
    monkeypatch.setenv("WININ_EXECUTE_ENABLED", "true")
    monkeypatch.setenv("WININ_WRITE_WINDOW_START", "0")     # force in-window
    monkeypatch.setenv("WININ_WRITE_WINDOW_END", "24")
    assert _should_write({}) is True                         # armed + in-window
    monkeypatch.setenv("WININ_WRITE_WINDOW_END", "0")        # force out-of-window
    assert _should_write({}) is False                        # armed but window closed -> SYNC
    monkeypatch.setenv("WININ_EXECUTE_ENABLED", "false")     # not armed
    monkeypatch.setenv("WININ_WRITE_WINDOW_END", "24")
    assert _should_write({}) is False                        # in-window but not armed -> SYNC


class FakeReader:
    def __init__(self, found=True, candidates=None, raises=False):
        self.found = found; self.candidates = candidates or []; self.raises = raises; self.calls = []

    def read_customer(self, phone, expected_name=None):
        self.calls.append(phone)
        if self.raises:
            raise RuntimeError("scrape boom")
        return {"found": self.found, "candidates": list(self.candidates)}


class FakeStore:
    def __init__(self): self.reconciled = []
    def set_reconciled(self, row_keys, state): self.reconciled.append((tuple(row_keys), state))


class FakeEmailStore:
    def __init__(self, already=False, flip_raises=False):
        self.already = already; self.flip_raises = flip_raises; self.flips = []
    def is_reconciled(self, mid): return self.already
    def mark_reconciled(self, mid, ref):
        if self.flip_raises:
            raise RuntimeError("flip boom")
        self.flips.append((mid, ref)); return 1


class FakeDepositGraph:
    def __init__(self, result): self.result = result; self.calls = []
    def invoke(self, state): self.calls.append(state); return dict(self.result)


def _state(**over):
    st = {"message_id": "m1", "phone": "7875550100", "amount_cents": 2000, "ath_clock": None,
          "expected_name": "Juan", "note": "ATH Movil",
          "reader": FakeReader(), "store": FakeStore(), "email_store": FakeEmailStore(),
          "deposit_graph": FakeDepositGraph({"ledger_ref": "JO-1"})}
    st.update(over)
    return st


# ─── L1: the router (the safety core) ────────────────────────────────────────

def test_route_matched_syncs_not_writes():
    assert route_after_select({"matched": True, "customer_found": True}) == "mark_reconciled"

def test_route_not_found_holds():
    assert route_after_select({"matched": False, "customer_found": False}) == "hold_for_review"

def test_route_error_finalizes():
    assert route_after_select({"error": "scrape failed"}) == "finalize"

def test_route_guard_already_finalizes():
    assert route_after_select({"outcome": "already"}) == "finalize"

def test_route_outstanding_execute_off_is_sync_only():
    assert route_after_select({"matched": False, "customer_found": True, "write_mode": False}) == "mark_outstanding"

def test_route_outstanding_execute_on_writes():
    assert route_after_select({"matched": False, "customer_found": True, "write_mode": True}) == "post_deposit"


# ─── L1: post_deposit / persist ──────────────────────────────────────────────

def test_post_deposit_success_captures_journal():
    st = _state(deposit_graph=FakeDepositGraph({"ledger_ref": "JO-9"}))
    out = post_deposit(st)
    assert out.get("posted_ref") == "JO-9" and not out.get("error")

def test_post_deposit_no_journal_ref_is_error_not_posted():
    st = _state(deposit_graph=FakeDepositGraph({"error": "iwcs execution failed"}))
    out = post_deposit(st)
    assert not out.get("posted_ref") and out.get("error")

def test_post_deposit_needs_review_holds_not_errors():
    st = _state(deposit_graph=FakeDepositGraph({"needs_review": True, "error": "duplicate-check: needs human review"}))
    out = post_deposit(st)
    assert not out.get("posted_ref") and out.get("outcome") == "needs_review"

def test_post_deposit_empty_result_refuses_to_claim_posted():
    st = _state(deposit_graph=FakeDepositGraph({}))
    out = post_deposit(st)
    assert not out.get("posted_ref") and out.get("error")

def test_persist_posted_flips_email_with_ref():
    es = FakeEmailStore()
    st = _state(email_store=es, posted_ref="JO-7")
    out = persist_posted(st)
    assert out["outcome"] == "posted" and es.flips == [("m1", "JO-7")]

def test_persist_posted_email_flip_failure_is_error():
    st = _state(email_store=FakeEmailStore(flip_raises=True), posted_ref="JO-7")
    out = persist_posted(st)
    assert out["outcome"] == "error"


# ─── L2: end-to-end scenarios (run_pipeline_once) ────────────────────────────

def test_e2e_already_posted_syncs_never_writes():
    dg = FakeDepositGraph({"ledger_ref": "SHOULD-NOT-BE-USED"})
    st = _state(reader=FakeReader(found=True, candidates=[{"row_key": "k1", "credit_cents": 2000}]),
                deposit_graph=dg, write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "reconciled"
    assert dg.calls == []                                   # detected as posted -> NO write
    assert st["store"].reconciled[-1] == (("k1",), "finished")

def test_e2e_outstanding_execute_on_posts():
    es = FakeEmailStore()
    dg = FakeDepositGraph({"ledger_ref": "JO-500"})
    st = _state(reader=FakeReader(found=True, candidates=[]), email_store=es,
                deposit_graph=dg, write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "posted"
    assert len(dg.calls) == 1 and es.flips == [("m1", "JO-500")]

def test_e2e_outstanding_execute_off_is_sync_only():
    es = FakeEmailStore()
    dg = FakeDepositGraph({"ledger_ref": "NOPE"})
    st = _state(reader=FakeReader(found=True, candidates=[]), email_store=es,
                deposit_graph=dg, write_mode=False)
    out = run_pipeline_once(st)
    assert out["outcome"] == "outstanding"
    assert dg.calls == [] and es.flips == []                # no money, no flip

def test_e2e_needs_review_does_not_flip_email():
    es = FakeEmailStore()
    st = _state(reader=FakeReader(found=True, candidates=[]), email_store=es,
                deposit_graph=FakeDepositGraph({"needs_review": True, "error": "dup"}),
                write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "needs_review" and es.flips == []

def test_e2e_customer_not_found_holds():
    dg = FakeDepositGraph({"ledger_ref": "NOPE"})
    st = _state(reader=FakeReader(found=False), deposit_graph=dg, write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "needs_review" and dg.calls == []

def test_e2e_deposit_error_does_not_flip_email():
    es = FakeEmailStore()
    st = _state(reader=FakeReader(found=True, candidates=[]), email_store=es,
                deposit_graph=FakeDepositGraph({"error": "iwcs failed"}), write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "error" and es.flips == []

def test_e2e_scrape_error_never_writes():
    dg = FakeDepositGraph({"ledger_ref": "NOPE"})
    st = _state(reader=FakeReader(raises=True), deposit_graph=dg, write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "error" and dg.calls == []

def test_e2e_already_reconciled_skips_read_and_write():
    reader = FakeReader(found=True, candidates=[{"row_key": "k1", "credit_cents": 2000}])
    dg = FakeDepositGraph({"ledger_ref": "NOPE"})
    st = _state(reader=reader, email_store=FakeEmailStore(already=True), deposit_graph=dg, write_mode=True)
    out = run_pipeline_once(st)
    assert out["outcome"] == "already"
    assert reader.calls == [] and dg.calls == []            # guard short-circuits everything


# ─── L2: compiled graph smoke ────────────────────────────────────────────────

def test_compiled_graph_posts_end_to_end():
    es = FakeEmailStore()
    dg = FakeDepositGraph({"ledger_ref": "JO-777"})
    st = _state(reader=FakeReader(found=True, candidates=[]), email_store=es,
                deposit_graph=dg, write_mode=True)
    out = build_deposit_pipeline().invoke(st)
    assert out["outcome"] == "posted" and es.flips == [("m1", "JO-777")]
