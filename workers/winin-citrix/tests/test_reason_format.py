"""Tests for canonical Winin Reason string formatter (D-005).

Format spec verbatim from `memory/project_winin_workflow_canonical.md`:
    "<source> M/D/YYYY h<MM><am|pm> <nickname>"
    e.g. "ATH Movil 4/22/2026 821am Dev"

The example in the canonical doc came from Carlos's 8:21am ATH Móvil
deposit on 2026-04-22, demonstrated on the Zoom recording. We test
against that exact value as a golden anchor — any future change to the
formatter that fails this assertion is a regression against evidence.
"""
from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from winin_worker.reason_format import format_canonical_reason


PR = ZoneInfo("America/Puerto_Rico")


# ─── Golden anchor from the canonical doc ────────────────────────────────────

def test_canonical_example_from_workflow_doc():
    """The canonical-workflow memory's example MUST round-trip.

    Provenance: 2026-04-22 walkthrough recording, Carlos types
    "ATH Movil 4/22/2026 821am Dev" at the 8:21am point. If this assertion
    ever fails, the helper has drifted from evidence — fix the helper, not
    the test.
    """
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    out  = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 821am Dev"


# ─── Date/time shape ────────────────────────────────────────────────────────

def test_no_zero_padding_on_month_day():
    """Canonical format uses 4/3/2026, not 04/03/2026."""
    when = datetime(2026, 4, 3, 8, 21, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/3/2026 821am Dev"


def test_minutes_are_zero_padded():
    """Hours don't pad (8 not 08), but minutes do (821am not 821 or 81am)."""
    when = datetime(2026, 4, 22, 8, 5, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 805am Dev"


def test_noon_renders_as_12pm_not_0pm_or_12am():
    when = datetime(2026, 4, 22, 12, 0, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 1200pm Dev"


def test_midnight_renders_as_12am_not_0am():
    when = datetime(2026, 4, 22, 0, 0, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 1200am Dev"


def test_one_pm_renders_as_1pm():
    when = datetime(2026, 4, 22, 13, 7, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 107pm Dev"


def test_eleven_pm_renders_as_11pm():
    when = datetime(2026, 4, 22, 23, 59, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 1159pm Dev"


# ─── Timezone handling ──────────────────────────────────────────────────────

def test_aware_utc_converts_to_pr_time():
    """8:21am PR (UTC-4) is 12:21 UTC. Both representations must produce
    the same canonical string — the audit trail is operator-local."""
    utc_dt = datetime(2026, 4, 22, 12, 21, tzinfo=timezone.utc)
    out = format_canonical_reason(source="ATH Movil", when=utc_dt, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 821am Dev"


def test_naive_datetime_is_treated_as_utc():
    """Naive datetimes are assumed UTC — defensive choice; the worker should
    pass aware datetimes, but a naive value must still produce a
    deterministic, documented result instead of crashing."""
    naive_utc = datetime(2026, 4, 22, 12, 21)  # ← no tzinfo
    out = format_canonical_reason(source="ATH Movil", when=naive_utc, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 821am Dev"


def test_late_night_utc_rolls_back_one_day_in_pr():
    """A timestamp at 02:00 UTC on the 23rd is 22:00 PR on the 22nd. The
    canonical string must use PR's calendar date — not UTC's."""
    utc_dt = datetime(2026, 4, 23, 2, 0, tzinfo=timezone.utc)
    out = format_canonical_reason(source="ATH Movil", when=utc_dt, nickname="Dev")
    assert out == "ATH Movil 4/22/2026 1000pm Dev"


# ─── Source / nickname validation ───────────────────────────────────────────

def test_alternate_source_label_for_cash_app():
    """Forward-looking — when the Cash App parser branch lands, the label
    flows through unchanged. The formatter doesn't enumerate sources."""
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    out = format_canonical_reason(source="Cash App", when=when, nickname="Dev")
    assert out == "Cash App 4/22/2026 821am Dev"


def test_alternate_nickname_passes_through():
    """When Carlos assigns the bot a real nickname, it replaces 'Dev' verbatim."""
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    out = format_canonical_reason(source="ATH Movil", when=when, nickname="A.Movil")
    assert out == "ATH Movil 4/22/2026 821am A.Movil"


def test_source_and_nickname_are_trimmed():
    """Tolerate caller whitespace; the IWCS field has no use for trailing spaces."""
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    out = format_canonical_reason(source="  ATH Movil  ", when=when, nickname="  Dev  ")
    assert out == "ATH Movil 4/22/2026 821am Dev"


@pytest.mark.parametrize("bad", ["", "   ", "\t\n"])
def test_empty_source_refuses(bad):
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    with pytest.raises(ValueError, match="source is required"):
        format_canonical_reason(source=bad, when=when, nickname="Dev")


@pytest.mark.parametrize("bad", ["", "   ", "\t\n"])
def test_empty_nickname_refuses(bad):
    when = datetime(2026, 4, 22, 8, 21, tzinfo=PR)
    with pytest.raises(ValueError, match="nickname is required"):
        format_canonical_reason(source="ATH Movil", when=when, nickname=bad)
