"""Tests for deterministic value-date stamping + tolerance (B5).

Hermetic: the clock is injected, so no reliance on the wall clock or on tzdata. Proves
the server-tz stamp, strict format validation, and the ±1-day boundary tolerance.
"""
from __future__ import annotations

import pathlib
import sys

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.value_date import (  # noqa: E402
    is_valid_value_date,
    parse_value_date,
    stamp_today,
    within_tolerance,
)

# 2026-07-05 03:00:00 UTC — still 2026-07-04 in Puerto Rico (UTC-4, 23:00 the prior day).
UTC_JUL5_0300 = 1783220400.0   # calendar.timegm((2026,7,5,3,0,0))


def test_stamp_uses_server_timezone_across_midnight():
    # Default offset -4 (AST): 03:00 UTC on the 5th is 23:00 on the 4th locally.
    assert stamp_today(now=UTC_JUL5_0300) == "07/04/2026"
    # A UTC-based stamp (offset 0) would wrongly read the 5th — this is the skew we avoid.
    assert stamp_today(now=UTC_JUL5_0300, offset_hours=0) == "07/05/2026"


def test_stamp_format_is_mm_dd_yyyy():
    s = stamp_today(now=UTC_JUL5_0300)
    assert is_valid_value_date(s)
    assert len(s) == 10 and s[2] == "/" and s[5] == "/"


def test_validation_rejects_garbage_and_wrong_format():
    assert is_valid_value_date("07/05/2026") is True
    assert is_valid_value_date("2026-07-05") is False    # ISO, not IWCS format
    assert is_valid_value_date("13/40/2026") is False    # not a real date
    assert is_valid_value_date("") is False
    assert is_valid_value_date(None) is False            # type: ignore[arg-type]
    assert parse_value_date("7/5/2026") is not None      # single-digit month/day ok


def test_within_tolerance_boundary():
    assert within_tolerance("07/05/2026", "07/05/2026") is True    # same day
    assert within_tolerance("07/05/2026", "07/04/2026") is True    # -1 day (skew)
    assert within_tolerance("07/05/2026", "07/06/2026") is True    # +1 day
    assert within_tolerance("07/05/2026", "07/07/2026") is False   # 2 days apart
    assert within_tolerance("07/01/2026", "06/30/2026") is True    # month boundary
    assert within_tolerance("garbage", "07/05/2026") is False      # malformed → fail closed
