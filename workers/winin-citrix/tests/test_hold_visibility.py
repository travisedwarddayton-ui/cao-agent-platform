"""A refusal must be RECORDED, and must stop being shown once it is settled.

The gap: `hold_for_review` set an in-memory outcome and nothing else, so the
reason died with the run. Two consecutive cron ticks reported `needs_review: 2`
then `outstanding: 2` for the same deposits and the UI rendered both identically,
because status is derived from one boolean. An operator could not tell "not posted
yet" (routine) from "the bot refused" (look at this now).
"""
from __future__ import annotations

from winin_worker.deposit_pipeline import (
    hold_for_review, mark_outstanding, run_pipeline_once,
)


class FakeHoldStore:
    def __init__(self) -> None:
        self.records: list[dict] = []
        self.cleared: list[str] = []

    def record(self, **kw):
        self.records.append(kw)
        return 1

    def clear(self, message_id):
        self.cleared.append(message_id)
        return 1


class TestHoldIsRecorded:
    def test_hold_records_message_phone_amount_and_reason(self) -> None:
        hs = FakeHoldStore()
        out = hold_for_review({
            "message_id": "abc123", "phone": "7871234567", "amount_cents": 5000,
            "error": "no IWCS account to credit", "hold_store": hs, "_run_id": "r1",
        })
        assert out["outcome"] == "needs_review"
        assert len(hs.records) == 1
        r = hs.records[0]
        assert r["message_id"] == "abc123"
        assert r["phone"] == "7871234567"
        assert r["amount_cents"] == 5000
        assert "no IWCS account" in r["reason"], "the REASON is the whole point"
        assert r["run_id"] == "r1"

    def test_reason_falls_back_when_there_is_no_error_string(self) -> None:
        """A hold with no error must still carry something an operator can read."""
        hs = FakeHoldStore()
        hold_for_review({"message_id": "m2", "phone": "787", "amount_cents": 100,
                         "hold_store": hs})
        assert hs.records[0]["reason"].strip(), "a hold must never be reasonless"

    def test_recording_failure_never_breaks_the_run(self) -> None:
        """Visibility is not allowed to take down the money path."""
        class Boom:
            def record(self, **kw):
                raise RuntimeError("lakehouse down")

        out = hold_for_review({"message_id": "m3", "phone": "787",
                               "amount_cents": 1, "hold_store": Boom()})
        assert out["outcome"] == "needs_review", "the outcome must survive a store failure"


class TestHoldIsCleared:
    def test_outstanding_clears_a_prior_hold(self) -> None:
        """'not posted yet' is routine — it must not keep showing an old refusal."""
        hs = FakeHoldStore()
        mark_outstanding({"message_id": "abc123", "hold_store": hs})
        assert hs.cleared == ["abc123"]

    def test_reconciled_clears_a_prior_hold(self) -> None:
        """A deposit that settles must stop being reported as held."""
        hs = FakeHoldStore()
        state = {
            "message_id": "abc123", "phone": "7871234567", "amount_cents": 5000,
            "hold_store": hs,
            "reader": _FakeReader(found=True, candidates=[
                {"row_key": "7871234567:1", "credit_cents": 5000, "note": ""}]),
            "store": _FakeLedger(), "email_store": _FakeEmails(),
            "write_mode": False,
        }
        out = run_pipeline_once(state)
        assert out["outcome"] == "reconciled"
        assert "abc123" in hs.cleared, "settling must clear the refusal"


# ── minimal fakes: the pipeline is fully injectable, so no IWCS and no money ──

class _FakeReader:
    def __init__(self, found, candidates):
        self._f, self._c = found, candidates

    def read_customer(self, phone, expected_name=None):
        return {"found": self._f, "candidates": self._c}


class _FakeLedger:
    def set_reconciled(self, keys, state):
        return len(keys)


class _FakeEmails:
    def mark_reconciled(self, mid, ref):
        return 1


class TestHoldReasonsAreActionable:
    """A reason nobody can act on is barely better than no reason.

    Every hold on the not-found path used to read "could not confirm this deposit
    against IWCS" — true, useless, and identical whether the customer does not
    exist, the session died, or the page never rendered. Those need different
    responses from an operator, and the search graph already knew which it was;
    read_customer was throwing it away.
    """

    def _run(self, reason):
        class R:
            def read_customer(self, phone, expected_name=None):
                return {"found": False, "candidates": [], "reason": reason}
        hs = FakeHoldStore()
        state = {"message_id": "m1", "phone": "7871234567", "amount_cents": 2500,
                 "reader": R(), "store": _FakeLedger(), "email_store": _FakeEmails(),
                 "hold_store": hs, "write_mode": False}
        out = run_pipeline_once(state)
        return out, hs

    def test_the_specific_failure_reaches_the_hold(self) -> None:
        out, hs = self._run("search: could not reach the Customer search page "
                            "(visible screen is None)")
        assert out["outcome"] == "needs_review"
        rec = hs.records[0]["reason"]
        assert "CUSTOMER NOT RESOLVED" in rec
        assert "7871234567" in rec, "an operator needs to know WHICH customer"
        assert "Customer search page" in rec, "the actual failure must survive"

    def test_distinct_failures_produce_distinct_reasons(self) -> None:
        """The whole point: two different faults must not look the same."""
        a, hsa = self._run("search: no records found for phone")
        b, hsb = self._run("search: window not at census resolution")
        assert hsa.records[0]["reason"] != hsb.records[0]["reason"]

    def test_a_reasonless_failure_still_says_something_useful(self) -> None:
        out, hs = self._run("")
        assert "CUSTOMER NOT RESOLVED" in hs.records[0]["reason"]
        assert "did not land" in hs.records[0]["reason"]
