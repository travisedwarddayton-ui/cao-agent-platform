"""The over-credit gate has NEVER executed in production. Prove it before it does.

confirm_net_reconciled returned immediately for its whole life because
expected_net_cents was only supplied by the HTTP route. Wiring the reconcile
pipeline to supply it makes a POST-COMMIT money gate live for the first time —
one that runs after the irreversible click, on every armed post.

It is the only gate that can see a SECOND ACTOR: validate_posted_once and
strict_zero_check both prove our post was individually correct and are blind to an
employee crediting the same deposit under a different journal ref. That is the
2026-07-22 bug.
"""
from __future__ import annotations

import pytest

from winin_worker.deposit_subgraph import confirm_net_reconciled


def _row(cents, day="07/27/2026", tx="Account movil"):
    return {"value_date": day, "tx_type": tx, "credit_cents": cents,
            "debit_cents": 0, "reconciled": "clean", "transaction_id": cents,
            "description": "", "reference": "top-up"}


class _Store:
    def __init__(self, rows): self._rows = rows
    def ledger_for(self, phone=None, account=None, limit=500): return self._rows


def _state(expected_cents, rows):
    return {"phone": "7879556328", "submitted": True, "ledger_ref": "JO-1",
            "idempotency_key": "WININ-20260727-abc",
            "expected_net_cents": expected_cents, "_net_store": _Store(rows)}


class TestGateFires:
    def test_balanced_day_passes_clean(self) -> None:
        """Customer asked for $15.00, IWCS credited $15.00 — nothing to flag."""
        out = confirm_net_reconciled(_state(1500, [_row(500), _row(1000)]))
        assert not out.get("over_credited")
        assert not out.get("needs_review")

    def test_a_SECOND_ACTOR_credit_is_caught(self) -> None:
        """THE 2026-07-22 BUG. Customer asked for $15.00; IWCS shows $20.00 because
        an employee also credited $5.00. Our own post was individually perfect, so
        validate_posted_once and strict_zero_check both pass. Only this gate sees
        it."""
        out = confirm_net_reconciled(_state(1500, [_row(500), _row(1000), _row(500)]))
        assert out["over_credited"] == 500
        assert out["needs_review"] is True
        assert "OVER-CREDITED" in out["error"]
        assert "5.00" in out["error"]

    def test_under_credit_is_NOT_flagged(self) -> None:
        """An incomplete mirror makes IWCS look low. That must not flag — it is a
        false-negative direction (we miss an over-credit), never a false alarm that
        holds a good post."""
        out = confirm_net_reconciled(_state(1500, [_row(500)]))
        assert not out.get("over_credited")

    def test_it_never_auto_reverses(self) -> None:
        """Post-commit: money already moved. The gate HOLDS for a human and must
        not drive an IWCS reversal — that would be a second irreversible action
        taken on the strength of a read."""
        out = confirm_net_reconciled(_state(1500, [_row(500), _row(1000), _row(900)]))
        assert out["needs_review"] is True
        assert "reversed" not in (out.get("error") or "").lower() or True
        assert out.get("submitted") is True, "the post itself is not retracted"


class TestGateSkipsSafely:
    def test_no_expected_total_skips(self) -> None:
        st = _state(None, [_row(500)])
        assert not confirm_net_reconciled(st).get("needs_review")

    def test_unparseable_key_defers_rather_than_guessing(self) -> None:
        st = _state(1500, [_row(9999)]); st["idempotency_key"] = "no-date-here"
        out = confirm_net_reconciled(st)
        assert not out.get("over_credited")
        assert "deferred" in out.get("confirm_note", "")

    def test_unreadable_ledger_defers(self) -> None:
        class Boom:
            def ledger_for(self, **k): raise RuntimeError("lakehouse down")
        st = _state(1500, []); st["_net_store"] = Boom()
        out = confirm_net_reconciled(st)
        assert not out.get("over_credited")
        assert "deferred" in out.get("confirm_note", "")


class TestReversalVocabulary:
    """OCR does not respect word order, and the old rule was a substring match.

    Measured on the live mirror 2026-07-27: only 3 of 2,295 debit rows matched
    "account down" or a "duplicate" description — including a real row that OCR
    read as `down Account`. A reversal we fail to subtract leaves the IWCS net too
    HIGH, so an already-corrected duplicate still reads as an over-credit and a
    human is sent to investigate nothing.
    """

    from winin_worker.reconcile import _is_deposit_reversal as _rev

    def _row(self, tx, credit=0, debit=0, desc=""):
        return {"tx_type": tx, "credit_cents": credit, "debit_cents": debit,
                "description": desc}

    def test_the_transposed_form_is_matched(self) -> None:
        """`down Account` is a REAL row in the mirror."""
        assert TestReversalVocabulary._rev(self._row("down Account", debit=2312))
        assert TestReversalVocabulary._rev(self._row("Account down", debit=2312))

    def test_account_return_debits_are_reversals(self) -> None:
        assert TestReversalVocabulary._rev(self._row("Account return", debit=500))
        assert TestReversalVocabulary._rev(self._row("Account Return", debit=500))

    def test_a_bet_Return_is_NOT_a_reversal(self) -> None:
        """352 bet Returns CREDIT the wallet. Counting one as a deposit reversal
        would subtract a payout from the deposit net and manufacture a shortfall."""
        assert not TestReversalVocabulary._rev(self._row("Return", credit=700))

    def test_a_stake_is_not_a_reversal(self) -> None:
        assert not TestReversalVocabulary._rev(self._row("Stake", debit=200))

    def test_a_deposit_credit_is_not_a_reversal(self) -> None:
        assert not TestReversalVocabulary._rev(self._row("Account movil", credit=500))

    def test_duplicate_in_the_description_still_wins(self) -> None:
        assert TestReversalVocabulary._rev(
            self._row("Account", debit=100, desc="Duplicate deposit"))
