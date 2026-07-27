"""A refunded ATH payment must never be credited as a deposit.

Every other money gate asks "has this deposit already been paid?". None asks
"should it still be paid?". So a refunded payment sits in the queue looking
payable, with NO matching credit in IWCS — precisely because the money went back —
and every existing gate passes. 24 refunds in 90 days, measured 2026-07-27.

The body below is a REAL refund email captured from the account.
"""
from __future__ import annotations

from winin_worker.deposit_pipeline import route_after_select
from winin_worker.refund_guard import find_refund, parse_refund, refund_clock

REAL_BODY = (
    "Hi The Stadium! Your refund related to the transaction #0060 received on "
    "Jul/20/2026, 07:38:48 PM was sent successfully. * * *Transaction ID:* #0067 "
    "*Amount:* $50.00 *From ATH® Card:* ATH Móvil - x6365 *Sent to:* "
    "pedro velazquez - (787) 955-6328 *Date:* Jul/20/2026, 08:17:59 PM"
)


class TestParse:
    def test_extracts_everything_needed_to_tie_it_to_a_deposit(self) -> None:
        r = parse_refund("You refunded $50.00 to pedro", REAL_BODY)
        assert r["ok"]
        assert r["amount_cents"] == 5000
        assert r["phone"] == "7879556328"
        assert r["original_txn"] == "0060"
        assert "07:38:48" in r["original_ath"]

    def test_uses_the_ORIGINAL_time_not_the_refund_time(self) -> None:
        """The body carries two timestamps. 07:38:48 PM is when the customer PAID
        (the deposit's ATH time, our join key); 08:17:59 PM is when the money went
        back. Matching on the refund's own time would never line up with any
        deposit."""
        r = parse_refund("You refunded $50.00 to pedro", REAL_BODY)
        assert refund_clock(r["original_ath"]) == 7 * 60 + 38     # 19:38 folded
        assert refund_clock(r["original_ath"]) != 8 * 60 + 17

    def test_no_phone_fails_closed(self) -> None:
        r = parse_refund("You refunded $9.00 to someone", "Amount: $9.00 but no recipient line")
        assert not r["ok"] and "phone" in r["reason"]

    def test_falls_back_to_the_subject_for_amount(self) -> None:
        r = parse_refund("You refunded $12.00 to Ana",
                         "Sent to: Ana Ruiz - (787) 555-1212 and nothing else")
        assert r["ok"] and r["amount_cents"] == 1200


class FakeRefunds:
    def __init__(self, rows): self._rows = rows
    def for_phone(self, phone): return self._rows


class TestMatching:
    def _row(self, **kw):
        base = {"message_id": "m1", "phone": "7879556328", "amount_cents": 5000,
                "original_ath": "Jul/20/2026, 07:38:48 PM", "original_txn": "0060"}
        base.update(kw); return base

    def test_matches_on_amount_and_original_time(self) -> None:
        hit = find_refund("7879556328", 5000, 7*60+38, store=FakeRefunds([self._row()]))
        assert hit and hit["message_id"] == "m1"

    def test_different_amount_does_not_match(self) -> None:
        assert find_refund("7879556328", 2500, 7*60+38,
                           store=FakeRefunds([self._row()])) is None

    def test_far_away_time_does_not_match(self) -> None:
        assert find_refund("7879556328", 5000, 3*60+00,
                           store=FakeRefunds([self._row()])) is None

    def test_unreadable_original_time_matches_on_amount_alone(self) -> None:
        """Deliberately WIDER than the credit matcher. A false positive costs a
        deposit held for a human; a false negative credits money already
        returned."""
        hit = find_refund("7879556328", 5000, 7*60+38,
                          store=FakeRefunds([self._row(original_ath="")]))
        assert hit is not None


class TestRouting:
    def _state(self, rows):
        return {"phone": "7879556328", "amount_cents": 5000, "ath_clock": 7*60+38,
                "matched": False, "customer_found": True, "write_mode": True,
                "refund_store": FakeRefunds(rows)}

    def test_a_refunded_deposit_is_never_posted(self) -> None:
        """The decisive test: armed, customer found, no matching credit — every
        other gate says POST. The refund gate must override."""
        st = self._state([{"message_id": "m1", "phone": "7879556328",
                           "amount_cents": 5000, "original_ath": "Jul/20/2026, 07:38:48 PM",
                           "original_txn": "0060"}])
        assert route_after_select(st) == "hold_for_review"
        assert "REFUNDED" in st.get("hold_reason", "")

    def test_an_unrefunded_deposit_still_posts(self) -> None:
        assert route_after_select(self._state([])) == "post_deposit"

    def test_a_broken_refund_lookup_does_not_block(self) -> None:
        """Refund protection is additive; a store failure must not stall the queue."""
        class Boom:
            def for_phone(self, phone): raise RuntimeError("lakehouse down")
        st = self._state([]); st["refund_store"] = Boom()
        assert route_after_select(st) == "post_deposit"
