"""Tests for the Balance-history LIST parser (arms G10 Tier-3 read_transaction_rows).

Hermetic: synthetic table text in the plausible clipboard shapes (tab-delimited,
multi-space, header-driven, headerless). Proves the parser is HONEST — header-mapped when
a header is present, fails closed on column-order ambiguity, and only emits rows carrying
the reconcile match keys (amount + value_date).
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.ocr_read import parse_transaction_rows  # noqa: E402
from winin_worker.rpa_read import RPAClipboardReader  # noqa: E402


# ─── header-driven (tab-delimited) ────────────────────────────────────────────


def test_tab_header_maps_columns_and_extracts_rows():
    text = (
        "Value Date\tType\tAmount\tBalance\tReference\n"
        "04/22/2026\tMFCM: Top up of credit account - manual\t130.00\t130.75\tID=81671\n"
        "04/20/2026\tMFDM: Down of credit - manual\t20.00\t0.75\tID=81500\n"
    )
    rows = parse_transaction_rows(text)
    assert len(rows) == 2
    r = rows[0]
    assert r["value_date"] == "04/22/2026"
    assert r["amount"] == 130.00 and r["balance_after"] == 130.75
    assert r["ledger_ref"] == "81671"
    assert "MFCM" in r["type"]


def test_multispace_header_is_also_parsed():
    text = (
        "Value Date    Type            Amount    Balance\n"
        "04/22/2026    MFCM: Top up    130.00    130.75\n"
    )
    rows = parse_transaction_rows(text)
    assert len(rows) == 1 and rows[0]["amount"] == 130.0 and rows[0]["value_date"] == "04/22/2026"


def test_header_column_order_is_respected_not_assumed():
    # Amount BEFORE date — a positional parser would mis-read; the header map gets it right.
    text = (
        "Amount\tValue Date\tReference\n"
        "130.00\t04/22/2026\tID=81671\n"
    )
    rows = parse_transaction_rows(text)
    assert rows[0]["amount"] == 130.00 and rows[0]["value_date"] == "04/22/2026"


# ─── quality gate: drop chrome / totals / match-key-less rows ─────────────────


def test_rows_missing_match_keys_are_dropped():
    text = (
        "Value Date\tType\tAmount\n"
        "04/22/2026\tMFCM: Top up\t130.00\n"     # good
        "\tTotal\t150.00\n"                       # no date → dropped
        "04/23/2026\tPending\t\n"                 # no amount → dropped
    )
    rows = parse_transaction_rows(text)
    assert len(rows) == 1 and rows[0]["amount"] == 130.0


def test_empty_or_garbage_yields_no_rows():
    assert parse_transaction_rows("") == []
    assert parse_transaction_rows(None) == []
    assert parse_transaction_rows("just some\nheaderless chrome text") == []


# ─── headerless fallback: fail closed on money ambiguity ──────────────────────


def test_headerless_single_money_is_extracted():
    # No recognisable header → pattern fallback; one money value ⇒ that's the amount.
    text = "04/22/2026 MFCM top up 130.00 ID=81671"
    rows = parse_transaction_rows(text)
    assert len(rows) == 1
    assert rows[0]["amount"] == 130.00 and rows[0]["value_date"] == "04/22/2026"
    assert rows[0]["ledger_ref"] == "81671"


def test_headerless_two_money_values_fails_closed():
    # amount + running balance with no header to order them → refuse to guess → dropped.
    text = "04/22/2026 MFCM top up 130.00 130.75 ID=81671"
    assert parse_transaction_rows(text) == []


def test_explicit_column_map_override():
    text = "04/22/2026|130.00|ID=81671"          # operator-supplied delimiter/mapping
    rows = parse_transaction_rows(
        text.replace("|", "\t"), columns=["value_date", "amount", "ledger_ref"])
    assert rows[0]["amount"] == 130.0 and rows[0]["ledger_ref"] == "81671"


# ─── reader wiring: fail closed on geometry, parse when present ───────────────


def test_reader_fails_closed_when_region_uncalibrated():
    reader = RPAClipboardReader(regions={}, copy_region_fn=lambda d, r: "unused")
    assert reader.read_transaction_rows(page=None) is None


def test_reader_parses_when_region_present():
    table = (
        "Value Date\tType\tAmount\tBalance\tReference\n"
        "04/22/2026\tMFCM: Top up\t130.00\t130.75\tID=81671\n"
    )
    reader = RPAClipboardReader(
        regions={"balance_history_list_region": [10, 20, 900, 400]},
        copy_region_fn=lambda display, rect: table,
    )
    rows = reader.read_transaction_rows(page=None)
    assert rows is not None and len(rows) == 1 and rows[0]["ledger_ref"] == "81671"


def test_reader_returns_none_when_no_trustworthy_rows():
    reader = RPAClipboardReader(
        regions={"balance_history_list_region": [10, 20, 900, 400]},
        copy_region_fn=lambda display, rect: "chrome only, no rows",
    )
    assert reader.read_transaction_rows(page=None) is None      # fail closed, not []
