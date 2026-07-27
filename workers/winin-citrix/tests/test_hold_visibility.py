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


class TestMoneyLegRefusalsAreVisible:
    """The refusals that matter MOST were the least visible.

    post_deposit sets outcome=needs_review and returns straight to finalize,
    bypassing hold_for_review — so money-leg refusals never reached the holds
    table and never appeared on the Finance view. "The click landed and we could
    not verify it" is the worst state this system can reach; it was invisible.
    """

    def _post(self, graph_result):
        class G:
            def invoke(self, st): return graph_result
        hs = FakeHoldStore()
        state = {
            "message_id": "m9", "phone": "7871234567", "amount_cents": 5000,
            "idempotency_key": "WININ-20260727-m9", "received_at": "2026-07-27T12:00:00Z",
            "deposit_graph": G(), "hold_store": hs,
            "posting_ledger": _AlwaysProceed(),
        }
        from winin_worker.deposit_pipeline import finalize, post_deposit
        out = finalize(post_deposit(state))
        return out, hs

    def test_landed_but_unverified_is_recorded_and_shouts(self) -> None:
        """Submitted with no journal ref — money may have moved."""
        out, hs = self._post({"submitted": True, "ledger_ref": None, "error": None})
        assert out["outcome"] == "needs_review"
        assert hs.records, "a money-leg refusal MUST reach the holds table"
        r = hs.records[0]["reason"]
        assert "SUBMITTED BUT UNVERIFIED" in r
        assert "MONEY MAY HAVE MOVED" in r
        assert "never auto-retry" in r

    def test_posted_but_flagged_is_recorded(self) -> None:
        out, hs = self._post({"submitted": True, "ledger_ref": "JO-123",
                              "needs_review": True, "error": "over-credit suspected"})
        assert out["outcome"] == "needs_review"
        assert "POSTED, NEEDS REVIEW" in hs.records[0]["reason"]
        assert "JO-123" in hs.records[0]["reason"]

    def test_a_reason_exists_even_with_no_error_string(self) -> None:
        """The branch used to attach a reason only when `err` was non-empty."""
        out, hs = self._post({"submitted": True, "ledger_ref": None, "error": None})
        assert hs.records[0]["reason"].strip()


class _AlwaysProceed:
    """Posting-ledger stub implementing the interface deposit_idempotency.claim
    actually uses (find_by_key / record / promote / release_pending) — no prior
    claim exists, so the caller is cleared to execute."""
    def find_by_key(self, k): return None
    def record(self, entry): return True          # won the claim
    def promote(self, k, ledger_ref=None): return None
    def release_pending(self, k): return None
    def find_by_ledger_ref(self, ref): return None


class TestOverCreditBackstopIsSupplied:
    """WININ-001's backstop was dead code on the path that actually posts.

    confirm_net_reconciled returns immediately unless expected_net_cents is
    present, and only the HTTP /deposit endpoint ever supplied it. The reconcile
    pipeline -- the route that will post tonight -- never did, so the
    actor-agnostic over-credit catch never ran. That gate is the durable fix for
    the exact bug found on 2026-07-22: an EMPLOYEE crediting the same deposit
    under a different journal ref, which validate_posted_once and
    strict_zero_check cannot see because both only prove OUR post was correct.
    """

    class _Emails:
        def __init__(self, rows): self.rows = rows; self.calls = []
        def list_for_phone(self, phone, since_iso=None, until_iso=None, limit=500):
            self.calls.append((phone, since_iso, until_iso))
            return self.rows

    def test_expected_total_sums_the_day(self) -> None:
        from winin_worker.deposit_pipeline import _expected_same_day_cents
        es = self._Emails([{"amount_cents": 500}, {"amount_cents": 1000}])
        got = _expected_same_day_cents({
            "phone": "787-955-6328", "received_at": "2026-07-27T12:00:00Z",
            "email_store": es})
        assert got == 1500
        assert es.calls[0][0] == "7879556328", "phone must be normalised"

    def test_reconciled_deposits_still_count(self) -> None:
        """Excluding them would shrink the expected side and make every second
        deposit of the day look like an over-credit."""
        from winin_worker.deposit_pipeline import _expected_same_day_cents
        es = self._Emails([{"amount_cents": 500, "reconciled": True},
                           {"amount_cents": 700, "reconciled": False}])
        assert _expected_same_day_cents({
            "phone": "7879556328", "received_at": "2026-07-27T12:00:00Z",
            "email_store": es}) == 1200

    def test_unknown_inputs_return_None_and_skip_the_gate(self) -> None:
        """Never block a post on a bookkeeping read."""
        from winin_worker.deposit_pipeline import _expected_same_day_cents
        assert _expected_same_day_cents({"phone": "", "received_at": None}) is None

    def test_store_failure_returns_None(self) -> None:
        from winin_worker.deposit_pipeline import _expected_same_day_cents
        class Boom:
            def list_for_phone(self, *a, **k): raise RuntimeError("lakehouse down")
        assert _expected_same_day_cents({
            "phone": "7879556328", "received_at": "2026-07-27T12:00:00Z",
            "email_store": Boom()}) is None
