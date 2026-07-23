"""PROOF of the CHECK->UPDATE->VALIDATE->CONFIRM flow.

Each test demonstrates one guarantee with fake stores. The load-bearing one is
test_replay_is_blocked_at_check: a duplicate attempt is stopped at CHECK, so IWCS
is posted to EXACTLY ONCE — the double is prevented, not merely detected.
"""
import pytest

from winin_worker.deposit_flow import run_deposit_flow


class FakeClaimStore:
    """Durable claim store: claim() is atomic insert-if-absent (a real Mongo
    unique index gives the same all-or-nothing semantics)."""
    def __init__(self):
        self.claims = {}   # key -> {"state": "held"|"settled", "journal": ...}
        self.claim_calls = 0

    def claim(self, key):
        self.claim_calls += 1
        if key in self.claims:
            return False              # already claimed -> loser
        self.claims[key] = {"state": "held", "journal": None}
        return True

    def record_executed(self, key, journal_ref):
        self.claims[key]["journal"] = journal_ref

    def settle(self, key, journal_ref):
        self.claims[key] = {"state": "settled", "journal": journal_ref}

    def release(self, key):
        self.claims.pop(key, None)    # free it for a corrected retry


class FakeIwcs:
    """IWCS ledger stand-in. Each post appends a credit row carrying our
    ext_reference. `duplicate_on_post` forces the (bad) case where the same key
    lands twice, so VALIDATE has something to catch."""
    def __init__(self, duplicate_on_post=False, seed_rows=None):
        self.rows = list(seed_rows or [])         # {ext, credit, debit}
        self.post_calls = 0
        self._dup = duplicate_on_post

    def post(self, *, customer, amount_cents, ext_reference):
        self.post_calls += 1
        self.rows.append({"ext": ext_reference, "credit": amount_cents, "debit": 0})
        if self._dup:
            self.rows.append({"ext": ext_reference, "credit": amount_cents, "debit": 0})
        return f"JO-{9000 + self.post_calls}"

    def count_by_ext_reference(self, customer, ext_reference):
        return sum(1 for r in self.rows if r.get("ext") == ext_reference and r.get("credit"))

    def reverse_extras(self, customer, ext_reference, keep=1):
        hits = [r for r in self.rows if r.get("ext") == ext_reference and r.get("credit")]
        to_reverse = hits[keep:]
        for r in to_reverse:
            self.rows.append({"ext": ext_reference, "credit": 0, "debit": r["credit"]})
        return len(to_reverse)

    def net_deposits_cents(self, customer):
        return sum(r.get("credit", 0) - r.get("debit", 0) for r in self.rows)


def _flow(claim, iwcs, key="ATH-9395551234-5000-2026-07-22T15:36:34Z",
          ext="WININ-20260722-abc", amount=5000, emails=5000, employee=lambda: False):
    return run_deposit_flow(payment_key=key, ext_reference=ext, amount_cents=amount,
                            customer="C", claim_store=claim, iwcs=iwcs,
                            email_total_cents=emails, employee_post_present=employee)


def test_first_deposit_confirms_and_posts_once():
    claim, iwcs = FakeClaimStore(), FakeIwcs()
    r = _flow(claim, iwcs)
    assert r["outcome"] == "confirmed" and r["phase"] == "confirm"
    assert iwcs.post_calls == 1
    assert iwcs.count_by_ext_reference("C", "WININ-20260722-abc") == 1


def test_replay_is_blocked_at_check_so_post_fires_once():
    # THE PROOF: same payment key twice -> the second is blocked at CHECK ->
    # IWCS.post is called EXACTLY ONCE. The double never happens.
    claim, iwcs = FakeClaimStore(), FakeIwcs()
    first = _flow(claim, iwcs)
    second = _flow(claim, iwcs)                       # replay, identical key
    assert first["outcome"] == "confirmed"
    assert second["outcome"] == "blocked" and second["phase"] == "check"
    assert iwcs.post_calls == 1                       # <-- posted once, not twice
    assert iwcs.count_by_ext_reference("C", "WININ-20260722-abc") == 1


def test_concurrent_attempts_only_one_wins_the_claim():
    claim = FakeClaimStore()
    a, b = FakeIwcs(), FakeIwcs()
    ra = _flow(claim, a)
    rb = _flow(claim, b)                              # same key, "concurrent" second runner
    winners = [x for x in (ra, rb) if x["outcome"] == "confirmed"]
    losers = [x for x in (ra, rb) if x["outcome"] == "blocked"]
    assert len(winners) == 1 and len(losers) == 1
    assert a.post_calls + b.post_calls == 1           # total posts across both runners == 1


def test_validate_auto_reverses_a_double_that_slips_through_the_write():
    # If the write itself lands twice (IWCS glitch), VALIDATE reads our key back,
    # sees 2, and reverses the extra -> net one credit.
    claim, iwcs = FakeClaimStore(), FakeIwcs(duplicate_on_post=True)
    r = _flow(claim, iwcs)
    assert r["outcome"] == "reversed_double" and r["phase"] == "validate"
    assert iwcs.net_deposits_cents("C") == 5000       # one $50 net after reversal


def test_validate_flags_a_post_that_did_not_land():
    claim = FakeClaimStore()
    class NoLand(FakeIwcs):
        def post(self, **k):
            self.post_calls += 1
            return "JO-x"                             # returns a ref but writes NO row
    iwcs = NoLand()
    r = _flow(claim, iwcs)
    assert r["outcome"] == "failed" and r["phase"] == "validate"


def test_confirm_flags_employee_plus_bot_over_credit():
    # Employee already posted $50 (a row with no WININ ext); bot posts its $50.
    # Our key validates as 1, but the NET ($100) != the single $50 email -> review.
    claim = FakeClaimStore()
    iwcs = FakeIwcs(seed_rows=[{"ext": "manual", "credit": 5000, "debit": 0}])
    r = _flow(claim, iwcs, emails=5000)
    assert r["outcome"] == "needs_review" and r["phase"] == "confirm"


def test_employee_post_present_holds_before_any_write():
    claim, iwcs = FakeClaimStore(), FakeIwcs()
    r = _flow(claim, iwcs, employee=lambda: True)
    assert r["outcome"] == "needs_review" and r["phase"] == "check"
    assert iwcs.post_calls == 0                        # never posted
    assert "ATH-9395551234-5000-2026-07-22T15:36:34Z" not in claim.claims  # claim released for retry
