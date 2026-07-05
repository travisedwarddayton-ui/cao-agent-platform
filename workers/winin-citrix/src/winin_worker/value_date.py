"""Deterministic deposit value-date — B5 correctness.

IWCS assigns a deposit's *value date* server-side (the form has no date field), and
``reconcile_subgraph`` matches a just-posted transaction on ``amount + value_date +
credit``. So our ``value_date`` must equal the date IWCS will stamp — i.e. TODAY in the
IWCS server's timezone — or a real credit becomes un-matchable and reconcile fails closed
forever. Nothing produced it before; it was an optional input that defaulted to None.

Two correctness hazards this closes:
  1. **Never stamped.** value_date=None → reconcile's entry gate ("no value_date anchor")
     always fails closed. We now stamp today's server-tz date deterministically.
  2. **Midnight timezone skew.** Our host clock and the IWCS server can straddle midnight
     (host in UTC, server AST/UTC-4). A deposit stamped one calendar day here could be
     recorded on the adjacent day there. We stamp in the SERVER timezone (fixed UTC
     offset — Puerto Rico AST has no DST), and reconcile matches value_date within ±1 day
     so a boundary skew still matches. Uniqueness is preserved by amount+credit+customer
     scope: an adjacent same-amount deposit would make the match AMBIGUOUS → fail closed,
     never a wrong pick.

Fixed UTC offset (default -4 = Puerto Rico AST) avoids any tzdata dependency and is
deterministic; override with WININ_IWCS_UTC_OFFSET_HOURS. The clock is injectable
(``now_epoch``) so tests are hermetic — no reliance on the wall clock.
"""
from __future__ import annotations

import datetime as _dt
import logging
import os

from .posting_ledger import now_epoch

log = logging.getLogger(__name__)

_FMT = "%m/%d/%Y"   # IWCS Balance-history date format, e.g. 07/05/2026


def _offset_hours() -> float:
    raw = os.environ.get("WININ_IWCS_UTC_OFFSET_HOURS")
    if raw in (None, ""):
        return -4.0    # America/Puerto_Rico (AST, no DST) — the IWCS server locale
    try:
        return float(raw)
    except ValueError:
        log.warning("value_date: bad WININ_IWCS_UTC_OFFSET_HOURS=%r — using -4.0", raw)
        return -4.0


def stamp_today(now: float | None = None, offset_hours: float | None = None) -> str:
    """Today's date in the IWCS server timezone as 'MM/DD/YYYY'. Deterministic given an
    injected ``now`` epoch; defaults to the wall clock via ``now_epoch()``."""
    epoch = now_epoch() if now is None else float(now)
    off = _offset_hours() if offset_hours is None else float(offset_hours)
    local = _dt.datetime.fromtimestamp(epoch + off * 3600.0, _dt.timezone.utc)
    return local.strftime(_FMT)


def parse_value_date(s: str) -> _dt.date | None:
    """Parse 'MM/DD/YYYY' → date, or None if malformed. Strict (no partial/loose parsing)."""
    if not s or not isinstance(s, str):
        return None
    try:
        return _dt.datetime.strptime(s.strip(), _FMT).date()
    except ValueError:
        return None


def is_valid_value_date(s: str) -> bool:
    return parse_value_date(s) is not None


def within_tolerance(a: str, b: str, days: int = 1) -> bool:
    """True if two value dates are the same calendar day within ±``days`` (default ±1, for
    the midnight timezone-skew boundary). Malformed input → False (fail closed)."""
    da, db = parse_value_date(a), parse_value_date(b)
    if da is None or db is None:
        return False
    return abs((da - db).days) <= days
