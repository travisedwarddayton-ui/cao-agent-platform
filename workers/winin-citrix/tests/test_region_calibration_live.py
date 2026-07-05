"""Hermetic tests for the LIVE banner-region calibration (the load-bearing gap).

No tesseract, no PNGs: we hand-build OCR ``Word`` lists so the derive (`line` mode) and
the self-verify gate (`ledger_ref`/`voucher_ref`/`error`/`confirmation` kinds) are tested
purely. This proves the harness is ARMED for the supervised pass — each banner region is
committed only if the production parser reads a well-formed value back out of the derived
box, and a mis-placed box fails closed.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.region_calibration import (  # noqa: E402
    LIVE_ONLY,
    LIVE_REGION_SPECS,
    Word,
    derive_region,
    verify_region,
)


def _line(text: str, y: int = 300, x0: int = 400) -> list[Word]:
    """Lay a banner's tokens left-to-right on one row as OCR words."""
    words, x = [], x0
    for tok in text.split(" "):
        w = max(1, len(tok) * 10)
        words.append(Word(tok, x, y, w, 20, 90.0))
        x += w + 10
    return words


def _rect(words: list[Word]) -> list[int]:
    return [min(w.x for w in words) - 3, min(w.y for w in words) - 3,
            max(w.right for w in words) + 3, max(w.bottom for w in words) + 3]


# ─── derive: `line` mode boxes the whole banner ───────────────────────────────


def test_line_mode_boxes_the_anchor_line():
    words = _line("Journal posted. ID=81671")
    rect = derive_region(words, {"mode": "line", "find": "journal posted"})
    assert rect is not None
    # box spans every token on the line
    assert rect[0] <= min(w.x for w in words) and rect[2] >= max(w.right for w in words)


def test_line_mode_returns_none_when_anchor_absent():
    words = _line("Some unrelated toolbar text")
    assert derive_region(words, {"mode": "line", "find": "journal posted"}) is None


# ─── verify gate: ledger_ref / voucher_ref (format, tightens to equality) ─────


def test_ledger_ref_format_gate_passes_and_extracts():
    words = _line("Journal posted. ID=81671")
    ok, text = verify_region(words, _rect(words), "ledger_ref", None)
    assert ok and "81671" in text


def test_ledger_ref_tightens_to_equality_when_ground_truth_given():
    words = _line("Journal posted. ID=81671")
    assert verify_region(words, _rect(words), "ledger_ref", "81671")[0] is True
    assert verify_region(words, _rect(words), "ledger_ref", "99999")[0] is False


def test_ledger_ref_misplaced_box_fails_closed():
    words = _line("Journal posted. ID=81671")
    off = [0, 0, 10, 10]                       # box misses the banner entirely
    assert verify_region(words, off, "ledger_ref", None)[0] is False


def test_voucher_ref_format_gate():
    words = _line("Voucher created. V-55012")
    ok, text = verify_region(words, _rect(words), "voucher_ref", None)
    assert ok and "V-55012" in text
    assert verify_region(words, _rect(words), "voucher_ref", "V-55012")[0] is True
    assert verify_region(words, _rect(words), "voucher_ref", "V-00000")[0] is False


# ─── verify gate: error (presence, tightens to substring) ─────────────────────


def test_error_presence_gate():
    words = _line("Insufficient funds for this adjustment")
    assert verify_region(words, _rect(words), "error", None)[0] is True
    assert verify_region(words, _rect(words), "error", "insufficient")[0] is True
    assert verify_region(words, _rect(words), "error", "overdraft")[0] is False


def test_error_empty_box_fails_closed():
    words = _line("Insufficient funds")
    assert verify_region(words, [0, 0, 5, 5], "error", None)[0] is False


# ─── verify gate: confirmation (readable balance, cross-checks amount) ────────


def test_confirmation_reads_balance():
    words = _line("New trading balance 130.75 USD")
    ok, _ = verify_region(words, _rect(words), "confirmation", None)
    assert ok is True


def test_confirmation_cross_checks_amount_when_given():
    words = _line("New trading balance 130.75 USD")
    assert verify_region(words, _rect(words), "confirmation", 130.75)[0] is True
    assert verify_region(words, _rect(words), "confirmation", 9.99)[0] is False


# ─── the spec table itself is grounded and complete ───────────────────────────


def test_live_specs_cover_the_grounded_banner_regions():
    keys = {s["key"] for s in LIVE_REGION_SPECS}
    assert keys == {"ledger_ref_region", "confirmation_region",
                    "voucher_ref_region", "voucher_confirmation_region"}
    # every live spec is a `line`-mode banner with an anchor + a parser kind
    for s in LIVE_REGION_SPECS:
        assert s["mode"] == "line" and s["find"] and s["kind"]


def test_unobserved_rejection_banners_stay_operator_supplied():
    # NEVER ASSUME: no fabricated anchor for banners we never captured; the
    # Balance-history TABLE is operator-drag-selected (parser is header-driven).
    assert set(LIVE_ONLY) == {"error_region", "voucher_error_region",
                              "balance_history_list_region", "search_results_region"}
