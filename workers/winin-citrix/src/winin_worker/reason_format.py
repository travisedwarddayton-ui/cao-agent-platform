"""Canonical Winin Reason field formatter.

The IWCS Adjust Balance form has a single free-text Reason field. It is
the only audit signal the IWCS journal records — every compliance review
and incident reconstruction starts there. Carlos demonstrated the exact
format he types into it on the 2026-04-22 walkthrough recording (see
`memory/project_winin_workflow_canonical.md`):

    "<source> M/D/YYYY h<MM><am|pm> <nickname>"

with the example::

    "ATH Movil 4/22/2026 821am Dev"

Notable shape constraints from the recording:
  * source first, no surrounding quotes (e.g. "ATH Movil", future "Cash App")
  * date with no zero-padding on month/day (4/22, not 04/22)
  * time WITHOUT a colon, WITHOUT a space before am/pm, am/pm lowercase
    (821am — not "8:21 AM")
  * nickname last; identifies the operator. Manual operators sign with
    their personal nickname ("deal approved" for Carlos). The bot signs
    with whatever Carlos assigns it; "Dev" is the placeholder per the
    canonical doc until that decision lands.

All timestamps render in **America/Puerto_Rico**. Winin operates in PR;
the operator-side audit trail must reflect PR local time, not whatever
zone the worker VM happens to live in.

Pure function — no I/O, no global state. Tested as such.
"""
from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo


PR_TZ = ZoneInfo("America/Puerto_Rico")


def format_canonical_reason(
    *,
    source:    str,
    when:      datetime,
    nickname:  str,
) -> str:
    """Render the IWCS Reason string in the canonical format.

    Args:
        source: deposit source label, e.g. ``"ATH Movil"`` or ``"Cash App"``.
            Must be non-empty after trimming — the audit trail relies on
            knowing where the money came from.
        when: timestamp of the originating email (or deposit moment). Naive
            datetimes are interpreted as UTC; aware ones are converted to
            America/Puerto_Rico.
        nickname: operator nickname / initials, e.g. ``"Dev"``. Must be
            non-empty after trimming — the audit trail relies on knowing
            who (or what) performed the deposit.

    Returns:
        A string like ``"ATH Movil 4/22/2026 821am Dev"``.

    Raises:
        ValueError: when source or nickname are empty / whitespace-only.
    """
    src = (source or "").strip()
    if not src:
        raise ValueError(
            "source is required for the canonical Reason — "
            "the audit trail records where the deposit came from"
        )
    nick = (nickname or "").strip()
    if not nick:
        raise ValueError(
            "nickname is required for the canonical Reason — "
            "the audit trail records who performed the deposit"
        )

    aware = when if when.tzinfo is not None else when.replace(tzinfo=timezone.utc)
    pr = aware.astimezone(PR_TZ)

    date = f"{pr.month}/{pr.day}/{pr.year}"
    h12 = ((pr.hour + 11) % 12) + 1
    ampm = "am" if pr.hour < 12 else "pm"
    time_str = f"{h12}{pr.minute:02d}{ampm}"

    return f"{src} {date} {time_str} {nick}"
