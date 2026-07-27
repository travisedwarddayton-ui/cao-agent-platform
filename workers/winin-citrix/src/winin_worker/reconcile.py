"""Deposit reconciliation — validate that a customer's IWCS ledger BALANCES
against their deposit-email requests.

Travis's success test (2026-07-23 call): "there is the WININ ledger and the
original email which should balance." Each deposit EMAIL is one request for a
known amount; the IWCS ledger is what was actually credited. They must net out:

    net IWCS deposits (top-up credits - duplicate reversals)  ==  sum(email amounts)

A double that an operator already reversed nets to zero extra, so a corrected
double still BALANCES. An UNcorrected double shows as over_credited; a missing or
short post shows as under_credited. This cross-checks two independent sources of
truth (the email = the request, IWCS = reality), so it's robust even when the
per-row balance OCR is noisy — we only sum the deposit lines.

Pure functions, no I/O — unit-tested directly.
"""
from __future__ import annotations

import re
from datetime import date
from typing import Iterable, Optional


# ─── date windowing: compare email requests and IWCS rows over the SAME period ─
# The emails collection and a customer's IWCS ledger span different ranges, so an
# all-time email total can't balance an all-time IWCS net. Restrict BOTH sides to
# the same [start, end] window before reconciling.

def _parse_mdy(s: Optional[str]) -> Optional[date]:
    """Parse a leading 'MM/DD/YYYY' (IWCS value_date may carry trailing text like
    '07/22/2026 top-up'). Returns None when no date is present."""
    m = re.match(r"\s*(\d{2})/(\d{2})/(\d{4})", str(s or ""))
    if not m:
        return None
    try:
        return date(int(m.group(3)), int(m.group(1)), int(m.group(2)))
    except ValueError:
        return None


def rows_in_window(rows: Iterable[dict], start: date, end: date,
                   date_field: str = "value_date") -> list[dict]:
    """IWCS rows whose date falls in [start, end] inclusive. Rows with an
    unparseable date are DROPPED (conservative — an ambiguous date must not be
    counted into the net)."""
    out = []
    for r in rows:
        d = _parse_mdy(r.get(date_field))
        if d is not None and start <= d <= end:
            out.append(r)
    return out


def emails_in_window(emails: Iterable[dict], start: date, end: date,
                     date_field: str = "received_date") -> list[dict]:
    """Deposit-email requests whose date falls in [start, end] inclusive. Each
    email dict carries amount_cents and a date (a date object or an 'MM/DD/YYYY'
    string). Unparseable dates are DROPPED."""
    out = []
    for e in emails:
        v = e.get(date_field)
        d = v if isinstance(v, date) else _parse_mdy(v)
        if d is not None and start <= d <= end:
            out.append(e)
    return out


# ─── email side: parse the ATH deposit request from the notification subject ──
# Subject shape: "<name>-(AAA) BBB-CCCC te pagó $<amount>"  (Spanish) or
#                "<name>-(AAA) BBB-CCCC paid you $<amount>" (English).
_ATH_SUBJECT = re.compile(
    r"-\((?P<a>\d{3})\)\s*(?P<b>\d{3})[-\s]?(?P<c>\d{4}).*?\$(?P<amt>[\d,]+(?:\.\d{2})?)",
    re.IGNORECASE,
)


def parse_ath_email_subject(subject: str) -> Optional[dict]:
    """Parse an ATH deposit-notification subject into a request
    {customer_name, phone (10 digits), amount_cents}. Returns None if the subject
    is not an ATH payment notification."""
    if not subject:
        return None
    m = _ATH_SUBJECT.search(subject)
    if not m:
        return None
    phone = m.group("a") + m.group("b") + m.group("c")
    amount_cents = int(round(float(m.group("amt").replace(",", "")) * 100))
    name = subject[: m.start()].rstrip(" -").strip()
    return {"customer_name": name, "phone": phone, "amount_cents": amount_cents}


# ─── dedup: our mirror-write row and the scraped row are the SAME journal ──────

def _norm_journal_ref(ref: Optional[str]) -> str:
    """Normalize an IWCS journal reference to its numeric id so the mirror-write
    row ('97255') and the scraped row ('JO-97255', OCR 'J0-97255'/'3J0-97255')
    collapse to one. Returns '' when no digits are present (e.g. stake slips use
    'TR-...', which we don't dedupe against journals)."""
    digits = re.findall(r"\d+", ref or "")
    return digits[-1] if digits else ""


def dedupe_ledger_rows(rows: Iterable[dict]) -> list[dict]:
    """Collapse rows that refer to the same IWCS journal (our is_ours mirror-write
    row + the deterministically-scraped row), keeping the one whose running
    balance verified ('clean') so amounts are trustworthy. Rows without a numeric
    journal ref (stakes/returns) pass through untouched."""
    by_ref: dict[str, dict] = {}
    passthrough: list[dict] = []
    for r in rows:
        key = _norm_journal_ref(r.get("reference"))
        if not key:
            passthrough.append(r)
            continue
        prev = by_ref.get(key)
        if prev is None:
            by_ref[key] = r
        elif r.get("reconciled") == "clean" and prev.get("reconciled") != "clean":
            by_ref[key] = r   # prefer the balance-verified row
    return list(by_ref.values()) + passthrough


def _is_deposit_credit(row: dict) -> bool:
    """Is this credit row an ATH deposit?

    This used to match ONLY tx_type containing "top-up", on the belief that an ATH
    deposit always posts as 'Account top-up'. Measured against the live mirror on
    2026-07-27, that belief covers 29 of ~790 deposit rows. The real vocabulary,
    as OCR reads it:

        Account 337 · Account movil 219 · Account MOVIL DEPOSIT 145 ·
        Account MOVIL 45 · Account top-up 25 · movil 8 · top-up 4 ·
        Account Movil 4 · MOVIL DEPOSIT 3 · MOVIL 2

    So net_iwcs_deposits_cents was under-counting by roughly 25x, the discrepancy
    was always negative, and confirm_net_reconciled could never report an
    over-credit. That gate was wired up this session precisely to catch a second
    actor crediting the same deposit; with this predicate it would have gone live
    and still caught nothing.

    Now delegates to the ONE deposit classifier (reconcile_reader._is_deposit),
    which the candidate matcher already uses. Two predicates for one money concept
    is how they drift apart.

    A reversal must NEVER count here. The shared classifier matches a bare
    "account", which also matches "Account down" -- the reversal tx_type -- and
    net_iwcs_deposits_cents tests this predicate FIRST, so a down row would be
    counted as a credit instead of subtracted. The Carlos regression cases
    (hector / manuel / juan / ivan, the 2026-07-22 doubles) caught exactly that.
    A deposit credit also has to actually credit something.
    """
    from .reconcile_reader import _is_deposit
    if _is_deposit_reversal(row):
        return False
    if int(row.get("credit_cents") or 0) <= 0:
        return False
    return _is_deposit(row.get("tx_type"))


def _is_deposit_reversal(row: dict) -> bool:
    """Did this row take a deposit back out?

    A reversed duplicate posts as an 'Account down' debit, typically described
    'Duplicate deposit' (the c.saavedra corrections observed 2026-07-22). The
    original rule matched the literal substring "account down", which is
    word-order dependent -- and OCR does not respect word order. Measured on the
    live mirror 2026-07-27, the reversal vocabulary on DEBIT rows is:

        down Account 1  <-- the transposition the substring rule misses
        Account return 5 · Account Return 1 · Account 4 · Account deposit 3

    Only 3 of 2,295 debit rows matched. A reversal we fail to subtract leaves the
    IWCS net too HIGH, so a duplicate that was already corrected still reads as an
    over-credit and the deposit is held for a human who finds nothing wrong. Safe
    direction, but it is noise on a gate whose whole value is that people trust it.

    Matching is now word-set based, so order does not matter, and requires an
    actual DEBIT. That last condition is what keeps a bet `Return` -- which is a
    CREDIT, 352 of them -- from ever being read as a deposit reversal.
    """
    if int(row.get("debit_cents") or 0) <= 0:
        return False
    import re as _re
    tx = (row.get("tx_type") or "").strip().lower()
    desc = (row.get("description") or "").strip().lower()
    if "duplicate" in desc:
        return True
    words = set(_re.findall(r"[a-z]+", tx))
    if "account" in words and ("down" in words or "return" in words):
        return True
    return False


def net_iwcs_deposits_cents(rows: Iterable[dict]) -> int:
    """Net deposit movement in cents: top-up credits minus duplicate/down
    reversals. Stakes, returns, and shop withdrawals are NOT deposits and are
    excluded. Credit/debit are read from *_cents fields (integers) so no float
    money crosses this boundary."""
    net = 0
    for r in rows:
        if _is_deposit_credit(r):
            net += int(r.get("credit_cents") or 0)
        elif _is_deposit_reversal(r):
            net -= int(r.get("debit_cents") or 0)
    return net


def reconcile_customer(*, email_requests_cents: Iterable[int],
                       iwcs_rows: Iterable[dict],
                       customer: Optional[str] = None) -> dict:
    """Validate one customer: do their deposit emails balance their IWCS ledger?

    Returns a verdict dict:
      balanced=True                       → emails and IWCS net agree to the cent
      verdict='over_credited'  (disc > 0) → IWCS has MORE than requested — an
                                            UNcorrected double; operator must top down
      verdict='under_credited' (disc < 0) → IWCS has LESS — a missing/short deposit
    """
    email_total = sum(int(c) for c in email_requests_cents)
    iwcs_net = net_iwcs_deposits_cents(iwcs_rows)
    discrepancy = iwcs_net - email_total
    verdict = ("balanced" if discrepancy == 0
               else "over_credited" if discrepancy > 0
               else "under_credited")
    return {
        "customer":                customer,
        "email_total_cents":       email_total,
        "iwcs_net_deposit_cents":  iwcs_net,
        "discrepancy_cents":       discrepancy,
        "balanced":                discrepancy == 0,
        "verdict":                 verdict,
    }
