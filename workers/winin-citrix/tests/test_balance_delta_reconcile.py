"""A misread credit column must not make a PAID deposit look unpaid.

WHAT HAPPENED (2026-08-06)
──────────────────────────
Edwin Ramirez's $11.11 posted correctly — the IWCS balance moved 0.00 -> 11.11 at
tx 1325037. The credit COLUMN OCR'd as 21.11. select_match compares
credit_cents to the email amount exactly, so the deposit could never link and sat
"outstanding" while the money was already in the customer's wallet.

That is the dangerous direction of this failure. An unpaid deposit that reads
paid is caught by every downstream gate; a PAID deposit that reads unpaid invites
someone to pay it a second time.

WHY NOT DERIVE THE AMOUNT FROM THE DELTA
────────────────────────────────────────
Measured over the whole ledger, deriving the credit from the balance delta
reproduces the ATH email amount only 78.1% of the time — scraped rows are not
always adjacent, and a gap silently makes one delta span two transactions.

So we do not derive. We VERIFY a value we already hold: the email says $11.11,
and we ask whether the ledger's own arithmetic corroborates exactly that. The
corrupted column is never read on this path. There is no threshold and no
approximation, which is why accuracy is structural rather than statistical.

GUARDED THREE WAYS, because a balance delta can coincide (a bet return of the
same size): exact cent equality, a +/-3 day window, and a REFUSAL when more than
one row qualifies. Removing the date window takes candidates from 20 to 362 —
nearly all coincidences across unrelated history.

VALIDATED AGAINST THE REAL LEDGER (9,195 rows, 1,236 reconciled deposits):
    matches lost                     0
    matches moved to a different row 0
    newly recovered                  amount exact in 100% of cases
    the 2 rows it newly matches are the SAME rows already recorded as
    reconciled_ref — it independently rediscovers the known-correct link.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker.reconcile_subgraph import (annotate_balance_delta,
                                             select_match, _DELTA_KEY)


def _row(tx, credit, bal, *, rec="clean", scr=1.0, date="08/06/2026", key=None):
    return {"transaction_id": tx, "credit_cents": credit, "debit_cents": 0,
            "current_balance_cents": bal, "reconciled": rec, "scraped_at": scr,
            "value_date": date, "row_key": key or f"p:{tx}", "description": None}


# The live case: balance 0 -> 11.11 while the column misreads 21.11.
def _edwin():
    return [_row(1324837, 0, 0, key="a"),
            _row(1325037, 2111, 1111, rec="quarantined_math", key="b")]


from datetime import date
D = date(2026, 8, 6)


def test_the_misread_deposit_now_reconciles():
    rows = annotate_balance_delta(_edwin())
    # No date -> the fallback is unavailable, so this stays unmatched.
    assert select_match(rows, 1111, None) is None
    hit = select_match(rows, 1111, None, email_date=D)
    assert hit is not None and hit["row_key"] == "b"


def test_the_delta_path_recovers_the_TRUE_amount():
    """1111 is what the balance proves, and it is what now reconciles.

    Note the column path is UNCHANGED: a deposit whose email really said $21.11
    would still match this row on its column. That behaviour predates this fix
    and is not made worse by it — the new path only ever ADDS the 1111 link.
    """
    rows = annotate_balance_delta(_edwin())
    assert select_match(rows, 1111, None, email_date=D) is not None
    # and the untouched column path still behaves exactly as before
    assert select_match(rows, 2111, None, email_date=D) is not None


def test_a_clean_row_is_never_touched():
    """Strictly additive: the fallback only runs when the column match fails."""
    rows = annotate_balance_delta([_row(1, 0, 0, key="a"),
                                   _row(2, 500, 500, key="b")])
    hit = select_match(rows, 500, None, email_date=D)
    assert hit["row_key"] == "b"


def test_ambiguity_is_refused_not_guessed():
    rows = annotate_balance_delta([
        _row(1, 0, 0, key="a"),
        _row(2, 999, 1111, rec="quarantined_math", key="b"),
        _row(3, 999, 2222, rec="quarantined_math", key="c"),
    ])
    assert select_match(rows, 1111, None, email_date=D) is None


def test_the_date_window_rejects_a_coincidence():
    """A bet return of the same size months later must not be claimed."""
    rows = annotate_balance_delta([
        _row(1, 0, 0, key="a"),
        _row(2, 999, 1111, rec="quarantined_math", date="01/01/2026", key="b"),
    ])
    assert select_match(rows, 1111, None, email_date=D) is None
    assert select_match(rows, 1111, None, email_date=date(2026, 1, 1)) is not None


def test_only_quarantined_rows_are_eligible():
    """A row the scraper trusts must be matched on its column, not its delta."""
    rows = annotate_balance_delta([_row(1, 0, 0, key="a"),
                                   _row(2, 2111, 1111, rec="clean", key="b")])
    assert select_match(rows, 1111, None, email_date=D) is None


def test_deltas_do_not_span_scrape_passes():
    """Rows from different passes may have unscraped transactions between them,
    so their difference is not a single transaction's delta."""
    rows = annotate_balance_delta([_row(1, 0, 0, scr=1.0, key="a"),
                                   _row(2, 2111, 1111, rec="quarantined_math",
                                        scr=2.0, key="b")])
    assert rows[1].get(_DELTA_KEY) is None
    assert select_match(rows, 1111, None, email_date=D) is None


def test_annotation_preserves_the_callers_order():
    """REGRESSION GUARD. select_match returns same_amt[0] and mirror_reconcile
    documents "FIFO order preserved", so re-ordering silently changes WHICH
    credit a deposit links to. Returning the sorted list moved 2 historical
    deposits onto different rows before this was corrected."""
    given = [_row(9, 100, 100, key="z"), _row(1, 100, 100, key="a"),
             _row(5, 100, 100, key="m")]
    out = annotate_balance_delta(given)
    assert [r["row_key"] for r in out] == ["z", "a", "m"]
    assert out is given


def test_a_missing_balance_yields_no_delta():
    rows = annotate_balance_delta([
        _row(1, 0, None, key="a"),
        _row(2, 2111, 1111, rec="quarantined_math", key="b")])
    assert rows[1].get(_DELTA_KEY) is None
    assert select_match(rows, 1111, None, email_date=D) is None


def test_the_fallback_requires_a_date():
    """Without the window the same rule finds 362 candidates instead of 20 —
    nearly all coincidences. A caller with no date gets the old behaviour."""
    rows = annotate_balance_delta(_edwin())
    assert select_match(rows, 1111, None, email_date=None) is None
