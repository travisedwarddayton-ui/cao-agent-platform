"""A deposit that settled must stop showing as a refusal.

2026-07-29, measured on the live holds table: **8 of the 13 open holds were on
deposits with `reconciled = true`**. The operator's view carried

    CUSTOMER NOT RESOLVED for 4842749737: search.normalize_layout: window not …

for money that had already landed.

Why: the live path clears the hold when it reconciles
(`deposit_pipeline.run_pipeline_once` → `_clear_hold`), but `mirror_reconcile`
— which settles everything already credited without driving the UI, and which
does most of the reconciling — never touched the holds table. So the sequence

    live attempt fails on infrastructure → hold written
    → credit appears in the mirror → linked, reconciled=true
    → hold never cleared

left a permanent false refusal. That is the exact inverse of the question this
table was built to answer on the 2026-07-22 call ("these were just rejected —
why?"), and it is worse than silence: a refusal the operator cannot act on,
attached to money that settled.

Safe by construction: a hold is only ever cleared for a deposit the mirror has
just linked to a real credit. A genuine refusal is by definition NOT reconciled,
so this can never clear one.
"""
from __future__ import annotations

from winin_worker.reconcile_run import mirror_reconcile


# Reuse the PROVEN fixtures rather than re-deriving them: mirror_reconcile reads
# amount_usd via email_to_item, needs claimed_refs for the durable 1:1 guard, and
# calls ledger_for(phone). Hand-rolling those got the shapes wrong twice; the
# existing suite already has them right, and importing keeps them in sync.
from test_reconcile_run import FakeEmailStore, FakeLedger, _row, _credit


class RecordingHoldStore:
    def __init__(self):
        self.cleared = []

    def clear(self, message_id):
        self.cleared.append(message_id)
        return 1


def _patch_store(monkeypatch, store):
    import winin_worker.hold_store as hs
    monkeypatch.setattr(hs, "get_hold_store", lambda: store)


def test_a_mirror_linked_deposit_clears_its_hold(monkeypatch):
    holds = RecordingHoldStore()
    _patch_store(monkeypatch, holds)
    es = FakeEmailStore([_row("m1", "4842749737", 5.00)])
    led = FakeLedger({"4842749737": [_credit("rk-5", 500)]})

    summary, _ = mirror_reconcile(es, led)

    assert summary["reconciled"] == 1
    assert es.flipped == [("m1", "rk-5")]
    assert holds.cleared == ["m1"]          # the refusal no longer stands


def test_an_unmatched_deposit_keeps_its_hold(monkeypatch):
    # THE SAFETY PROPERTY: nothing was linked, so nothing may be cleared. A real
    # refusal must survive — it is the only signal the operator has.
    holds = RecordingHoldStore()
    _patch_store(monkeypatch, holds)
    es = FakeEmailStore([_row("m1", "7873682380", 5.00)])
    led = FakeLedger({"7873682380": []})            # no credit to match

    summary, _ = mirror_reconcile(es, led)

    assert summary["reconciled"] == 0 and summary["outstanding"] == 1
    assert holds.cleared == []
    assert es.flipped == []


def test_only_the_claimant_of_a_single_credit_is_cleared(monkeypatch):
    # Two requests, ONE credit: the older claims it and clears; the newer stays
    # outstanding and keeps whatever hold it has.
    holds = RecordingHoldStore()
    _patch_store(monkeypatch, holds)
    es = FakeEmailStore([_row("m_old", "7873682380", 5.00, "2026-07-28T14:00:00Z"),
                         _row("m_new", "7873682380", 5.00, "2026-07-28T20:00:00Z")])
    led = FakeLedger({"7873682380": [_credit("rk-1", 500)]})

    summary, _ = mirror_reconcile(es, led)

    assert summary["reconciled"] == 1 and summary["outstanding"] == 1
    assert holds.cleared == ["m_old"]


def test_a_broken_hold_store_never_breaks_reconciliation(monkeypatch):
    # Visibility is best-effort. If the holds table is unavailable the money path
    # must still settle — the deposit reconciling matters more than the record of
    # a refusal that no longer applies.
    class Exploding:
        def clear(self, message_id):
            raise RuntimeError("lakehouse down")

    _patch_store(monkeypatch, Exploding())
    es = FakeEmailStore([_row("m1", "4842749737", 5.00)])
    led = FakeLedger({"4842749737": [_credit("rk-5", 500)]})

    summary, _ = mirror_reconcile(es, led)

    assert summary["reconciled"] == 1
    assert es.flipped == [("m1", "rk-5")]
