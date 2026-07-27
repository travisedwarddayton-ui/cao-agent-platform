"""Offline unit tests for the pre-post gate validation harness (prepost_validate).
No live session, no lakehouse — the live sync and the mirror store are injected."""
from winin_worker.prepost_validate import (
    build_state, evaluate_gate, run_validation, note_from_received,
)


class _FakeStore:
    """check_no_duplicate's store contract, with injectable matches."""
    def __init__(self, clean=None, uncertain=None):
        self._clean = clean or []
        self._uncertain = uncertain or []

    def find_by_ext_reference(self, ext):
        return []

    def find_matching_deposit(self, *, phone, amount_cents, **kw):
        return [{"transaction_id": 1} for c in self._clean
                if c[0] == phone and c[1] == amount_cents]

    def find_uncertain_deposit(self, *, phone, amount_cents, **kw):
        return [{"transaction_id": 2} for c in self._uncertain
                if c[0] == phone and c[1] == amount_cents]


def _item(mid, phone, cents, expected=None):
    return {"message_id": mid, "phone": phone, "amount_cents": cents,
            "received_at": "2026-07-25T17:00:00Z", "expected": expected}


def test_build_state_dates_and_note():
    st = build_state(_item("abc123def", "787-555-0100", 1016), page=None)
    assert st["phone"] == "7875550100"
    assert st["amount"] == 10.16
    assert st["idempotency_key"].startswith("WININ-") and "-abc123" in st["idempotency_key"]
    assert "ATH Movil" in st["note"] and "$10.16" in st["note"]
    assert st["external_ref"] == "abc123def"   # message_id → find_by_ext_reference misses


def test_evaluate_refuses_when_clean_match_exists():
    store = _FakeStore(clean=[("7875550100", 1016)])
    r = evaluate_gate(_item("m1", "7875550100", 1016), dup_store=store,
                      sync_fn=lambda p, pg, expected_name=None: None)
    assert r["verdict"] == "refuse" and "double-post" in r["reason"]


def test_evaluate_passes_when_no_match():
    r = evaluate_gate(_item("m2", "7875550100", 339), dup_store=_FakeStore(),
                      sync_fn=lambda p, pg, expected_name=None: None)
    assert r["verdict"] == "pass" and not r["reason"]


def test_evaluate_holds_on_uncertain_match():
    store = _FakeStore(uncertain=[("7875550100", 2000)])
    r = evaluate_gate(_item("m3", "7875550100", 2000), dup_store=store,
                      sync_fn=lambda p, pg, expected_name=None: None)
    assert r["verdict"] == "refuse" and r["needs_review"] is True


def test_sync_failure_fails_closed(monkeypatch):
    monkeypatch.setenv("WININ_PREPOST_SYNC", "on")

    def boom(phone, page):
        raise RuntimeError("citrix session dead")
    r = evaluate_gate(_item("m4", "7875550100", 500), dup_store=_FakeStore(), sync_fn=boom)
    assert r["verdict"] == "refuse" and r["sync_failed"] is True


def test_run_validation_scores_against_oracle():
    store = _FakeStore(clean=[("7875550100", 2000)])   # only the $20 is "already posted"
    items = [
        _item("a", "7875550100", 2000, expected="refuse"),  # matches → refuse (correct)
        _item("b", "7875550100", 339, expected="pass"),     # no match → pass (correct)
    ]
    summary, results = run_validation(items, dup_store=store, sync_fn=lambda p, pg, expected_name=None: None)
    assert summary["total"] == 2 and summary["correct"] == 2 and summary["wrong"] == 0
    assert summary["refuse"] == 1 and summary["pass"] == 1
    assert all(r["ok"] for r in results)


def test_pr_day_window_for_a_given_pr_day():
    from winin_worker.prepost_validate import pr_day_window
    since, until = pr_day_window("2026-07-25")
    assert since == "2026-07-25T04:00:00Z"   # PR is UTC-4 → PR midnight = 04:00Z
    assert until == "2026-07-26T04:00:00Z"


def test_run_validation_flags_a_wrong_verdict():
    # oracle says already-posted (refuse) but the mirror has no match → gate passes → WRONG
    items = [_item("c", "7875550100", 2000, expected="refuse")]
    summary, results = run_validation(items, dup_store=_FakeStore(), sync_fn=lambda p, pg, expected_name=None: None)
    assert summary["wrong"] == 1 and results[0]["ok"] is False
