"""Mapping from email-side promo codes to IWCS voucher types (D-008).

When a deposit email arrives flagged as a first deposit and contains a
promo code (e.g. ``FIRST250``), the manual workflow Carlos demonstrated
on 2026-04-22 is to:

  1. Complete the cash deposit normally (Adjust Balance flow).
  2. Switch to the customer's Manage Vouchers page.
  3. Click ``Add new`` and pick the matching voucher type from a dropdown
     (e.g. ``First Time Deposit Match 2026 (FTDM 2026)``).
  4. Enter the same amount as the deposit (capped at the voucher's
     own max — Carlos noted "we match them up to two fifty").
  5. Save.

The catalog below pairs each email-code we know about with:

  - ``iwcs_voucher_type``: the literal string the agent must select in
    the IWCS dropdown. UI drift will eventually require updating this.
  - ``description``: the free-text label that goes in the Description
    field. Keeps voucher records human-readable.
  - ``max_amount``: the per-voucher cap from Winin policy. Voucher
    amount = ``min(deposit_amount, max_amount)``.

Refusal-on-unknown is a safety property: if a code is not in the
catalog, the orchestrator skips voucher issuance entirely and surfaces a
warning rather than silently picking the wrong voucher. The deposit
itself still posts because cash and voucher are separate IWCS actions
(see D-007 / docs/sportsbook/decisions-from-2026-04-22-zoom.md).

Maintenance: this module is the single source-of-truth. Adding a code
means appending one entry to ``WININ_PROMO_CATALOG`` — no other code
changes needed. Removing or editing entries is intentionally a code
change, not a config edit, so the change shows up in version control.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Mapping, Optional


@dataclass(frozen=True)
class VoucherSpec:
    """One row of the promo catalog."""
    code:               str       # exact email-side code (case-insensitive when looked up)
    iwcs_voucher_type:  str       # the literal dropdown option in IWCS Manage Vouchers
    description:        str       # value to type into the IWCS Description field
    max_amount:         float     # per-voucher cap (e.g. 250.0)


# ─── Catalog ────────────────────────────────────────────────────────────────
#
# Seeded with the one entry the 2026-04-22 walkthrough confirmed end-to-end:
# IWCS voucher type literal "First Time Deposit Match 2026 (FTDM 2026)",
# description "First Time Deposit Match", $250 cap.
#
# The email-side code that maps to this voucher type was NOT confirmed in
# the recording (Carlos described "five or six promo codes" without
# enumerating them). The placeholder code ``FTDM2026`` is included as a
# starting point — it will need to be replaced with the actual code Winin's
# email system emits, which a follow-up walkthrough or production sample
# will reveal.
#
# Until the real codes are confirmed, the orchestrator's
# refusal-on-unknown branch fires for every first-deposit email and the
# voucher is skipped — the deposit still posts, the operator gets a clear
# log line that the voucher needs manual issuance, and no money moves on
# guesswork. That is the correct safety posture.

WININ_PROMO_CATALOG: Mapping[str, VoucherSpec] = {
    "FTDM2026": VoucherSpec(
        code="FTDM2026",
        iwcs_voucher_type="First Time Deposit Match 2026 (FTDM 2026)",
        description="First Time Deposit Match",
        max_amount=250.00,
    ),

    # ─── Pending entries (G-3) ──────────────────────────────────────────
    #
    # Carlos noted on 2026-04-22 that there are "five or six promo
    # codes" — we have one confirmed (above). The codes below are the
    # generic patterns the email parser regex still recognises
    # (WELCOME\d+, MATCH\d+, BONUS\d+, FIRST\d+); they are NOT in the
    # catalog yet so the orchestrator's refusal-on-unknown branch fires
    # and the voucher is skipped (deposit still posts). To enable
    # automated voucher issuance for one of these, uncomment the
    # corresponding entry, replace the iwcs_voucher_type literal with
    # the exact dropdown label that appears in IWCS Manage Vouchers,
    # set the correct max_amount, and add a row to test_promo_catalog
    # asserting it shows up in lookup_voucher.
    #
    # "WELCOME50": VoucherSpec(
    #     code="WELCOME50",
    #     iwcs_voucher_type="<exact IWCS dropdown label>",
    #     description="Welcome Bonus",
    #     max_amount=50.00,
    # ),
    # "MATCH100": VoucherSpec(
    #     code="MATCH100",
    #     iwcs_voucher_type="<exact IWCS dropdown label>",
    #     description="Match Bonus",
    #     max_amount=100.00,
    # ),
    # "BONUS25": VoucherSpec(
    #     code="BONUS25",
    #     iwcs_voucher_type="<exact IWCS dropdown label>",
    #     description="Bonus",
    #     max_amount=25.00,
    # ),
    # "FIRST250": VoucherSpec(
    #     code="FIRST250",
    #     iwcs_voucher_type="<exact IWCS dropdown label>",
    #     description="First Deposit Bonus",
    #     max_amount=250.00,
    # ),
}


# ─── Catalog completeness check (G-3) ───────────────────────────────────────
#
# Helpers for diagnostics. Not used in the hot path — exported so
# operators / tests can introspect the catalog without parsing the dict
# directly.

def catalog_codes() -> tuple[str, ...]:
    """Tuple of all codes currently in the catalog. Useful for log
    messages ('catalog has 1 entry: FTDM2026') and for tests."""
    return tuple(spec.code for spec in WININ_PROMO_CATALOG.values())


def catalog_size() -> int:
    return len(WININ_PROMO_CATALOG)


def lookup_voucher(promo_code: Optional[str]) -> Optional[VoucherSpec]:
    """Look up a voucher spec by email-side promo code.

    Case-insensitive match. Returns None when ``promo_code`` is empty,
    None, or absent from the catalog. Callers MUST treat None as
    "skip voucher issuance" — never as "default to the first entry"
    or "assume FTDM."
    """
    if not promo_code:
        return None
    key = promo_code.strip().upper()
    if not key:
        return None
    # Catalog keys are stored upper-case for the case-insensitive match.
    for stored_key, spec in WININ_PROMO_CATALOG.items():
        if stored_key.upper() == key:
            return spec
    return None


def voucher_amount_for(deposit_amount: float, spec: VoucherSpec) -> float:
    """Voucher amount is min(deposit, max). Rounded to cents."""
    capped = min(float(deposit_amount), float(spec.max_amount))
    return round(capped + 1e-9, 2)
