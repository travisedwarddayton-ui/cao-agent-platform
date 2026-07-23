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

from typing import Iterable, Optional


def _is_deposit_credit(row: dict) -> bool:
    """An ATH deposit posts as an 'Account top-up' credit."""
    tx = (row.get("tx_type") or "").strip().lower()
    return "top-up" in tx or "top up" in tx


def _is_deposit_reversal(row: dict) -> bool:
    """A reversed duplicate posts as an 'Account down' debit, typically described
    'Duplicate deposit' (the c.saavedra corrections observed 2026-07-22)."""
    tx = (row.get("tx_type") or "").strip().lower()
    desc = (row.get("description") or "").strip().lower()
    return "account down" in tx or "duplicate" in desc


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
