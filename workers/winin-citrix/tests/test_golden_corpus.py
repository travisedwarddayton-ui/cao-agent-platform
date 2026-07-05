"""CI regression gate for the deterministic parse layer.

Replays the golden corpus of REAL IWCS strings (walkthrough-video OCR) through
the shared parsers and asserts every expected extraction. This is the automated
form of the 2026-07-05 manual dry-run — it would have caught the garbled-banner
→ wrong-ledger-id bug on its own. The SAME corpus is enforced at RUNTIME by the
`verify_parse_layer` money-gate node (deposit_subgraph); this test just fails the
build if it ever regresses.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.golden_corpus import GOLDEN, _apply, check_parse_layer  # noqa: E402


def test_parse_layer_is_healthy():
    """The whole corpus must parse exactly — empty failure list."""
    fails = check_parse_layer()
    assert fails == [], "parse-layer regression:\n  " + "\n  ".join(fails)


def test_corpus_covers_the_money_critical_kinds():
    """Guard the corpus itself: it must exercise every value the RPA reads to
    move/verify money, incl. the garbled-banner → None safety case."""
    kinds = {r["kind"] for r in GOLDEN}
    assert {"ledger_ref", "page_title", "tx_class", "tx_type", "balance"} <= kinds
    assert any(r["kind"] == "ledger_ref" and r["expect"] is None for r in GOLDEN), \
        "must keep the garbled-OCR → None regression case"


def test_each_record_individually():
    """Per-record so a failure names the exact string + provenance."""
    for r in GOLDEN:
        got = _apply(r["kind"], r["text"])
        assert got == r["expect"], f"{r['kind']} [{r['src']}] {r['text']!r}: got {got!r}"
