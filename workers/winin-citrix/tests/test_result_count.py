"""Tests for the search RESULTS-list row counter (arms read_result_count).

Hermetic synthetic lists. The counter feeds the exactly-one gate (0/1/>1/None), and its
conservative bias is safe because the authoritative identity check (verify_match's
name-match) runs downstream regardless.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.ocr_read import count_result_rows  # noqa: E402
from winin_worker.rpa_read import RPAClipboardReader  # noqa: E402


def test_empty_or_blank_is_zero():
    assert count_result_rows("") == 0
    assert count_result_rows(None) == 0
    assert count_result_rows("   \n  \n") == 0


def test_single_result_row_counts_one():
    text = "Name\tPhone\tAccount\nAda Lovelace\t7875551234\t353220999\n"
    assert count_result_rows(text) == 1


def test_multiple_result_rows_count_all():
    text = (
        "Name\tPhone\tAccount\n"
        "Ada Lovelace\t7875551234\t353220999\n"
        "Alan Turing\t7875559876\t353221000\n"
    )
    assert count_result_rows(text) == 2


def test_header_without_identifier_is_not_counted():
    # header-only list (no data rows) → 0
    assert count_result_rows("Name    Phone    Account\n") == 0


def test_chrome_lines_without_identifier_are_ignored():
    text = (
        "Search results\n"                 # chrome, no identifier
        "Ada Lovelace  7875551234\n"       # a real row
        "Showing 1 of 1\n"                 # footer chrome, no 6-digit run
    )
    assert count_result_rows(text) == 1


def test_multispace_rows_counted():
    text = "Ada Lovelace   7875551234\nAlan Turing   7875559876\n"
    assert count_result_rows(text) == 2


# ─── reader wiring ─────────────────────────────────────────────────────────────


def test_reader_fails_closed_when_region_uncalibrated():
    reader = RPAClipboardReader(regions={}, copy_region_fn=lambda d, r: "unused")
    assert reader.read_result_count(page=None) is None


def test_reader_counts_when_region_present():
    lst = "Name\tPhone\nAda Lovelace\t7875551234\n"
    reader = RPAClipboardReader(
        regions={"search_results_region": [10, 20, 900, 400]},
        copy_region_fn=lambda display, rect: lst,
    )
    assert reader.read_result_count(page=None) == 1


def test_reader_zero_results_is_zero_not_none():
    reader = RPAClipboardReader(
        regions={"search_results_region": [10, 20, 900, 400]},
        copy_region_fn=lambda display, rect: "",     # region read, no rows
    )
    assert reader.read_result_count(page=None) == 0
