"""Unit tests for the promo catalog (D-008).

Pure-function tests — no Citrix, no Anthropic. Guards the safety
properties:

  - Catalog lookups are case-insensitive (email codes can be UPPER or
    lower-case in the wild).
  - Unknown / missing / blank codes return None — the orchestrator's
    refusal-on-unknown branch depends on this.
  - Voucher amount is capped at the spec's max_amount and rounded to
    cents (Carlos: "we match them up to two fifty").
"""
from __future__ import annotations

from winin_worker.promo_catalog import (
    WININ_PROMO_CATALOG, VoucherSpec,
    lookup_voucher, voucher_amount_for,
)


def test_catalog_contains_ftdm_2026() -> None:
    """FTDM 2026 is the one entry confirmed by the 2026-04-22 walkthrough."""
    spec = WININ_PROMO_CATALOG.get("FTDM2026")
    assert spec is not None
    assert spec.iwcs_voucher_type == "First Time Deposit Match 2026 (FTDM 2026)"
    assert spec.description       == "First Time Deposit Match"
    assert spec.max_amount        == 250.00


def test_lookup_is_case_insensitive() -> None:
    for variant in ["FTDM2026", "ftdm2026", "Ftdm2026", "fTdM2026"]:
        spec = lookup_voucher(variant)
        assert spec is not None, f"lookup failed for variant {variant!r}"
        assert spec.code == "FTDM2026"


def test_lookup_strips_whitespace() -> None:
    assert lookup_voucher("  FTDM2026 ").code == "FTDM2026"
    assert lookup_voucher("\tFTDM2026\n").code == "FTDM2026"


def test_lookup_returns_none_for_unknown_code() -> None:
    """Refusal-on-unknown — never silently default to the first entry."""
    assert lookup_voucher("WELCOME9999") is None
    assert lookup_voucher("NOT_A_REAL_CODE") is None


def test_lookup_returns_none_for_blank_or_none() -> None:
    assert lookup_voucher(None) is None
    assert lookup_voucher("") is None
    assert lookup_voucher("   ") is None


def test_voucher_amount_caps_at_max() -> None:
    spec = WININ_PROMO_CATALOG["FTDM2026"]
    assert voucher_amount_for(100.0, spec)  == 100.00
    assert voucher_amount_for(250.0, spec)  == 250.00
    # Above cap: capped at max.
    assert voucher_amount_for(500.0, spec)  == 250.00
    assert voucher_amount_for(1000.0, spec) == 250.00


def test_voucher_amount_rounds_to_cents() -> None:
    spec = VoucherSpec(
        code="TEST", iwcs_voucher_type="t", description="d", max_amount=100.0,
    )
    # Floating-point arithmetic at the cap shouldn't produce 99.999... values.
    assert voucher_amount_for(100.0, spec) == 100.00
    assert voucher_amount_for(99.995, spec) == 100.00  # rounds to 100.00 (cap, but rounded)
    assert voucher_amount_for(50.005, spec) == 50.01


def test_voucher_amount_handles_zero_and_negative_inputs() -> None:
    """voucher_amount_for is a pure capper — it does not validate the
    input. Negative deposits would have been rejected upstream by the
    deposit() guards. We just confirm cap math doesn't surprise us."""
    spec = WININ_PROMO_CATALOG["FTDM2026"]
    assert voucher_amount_for(0.0,    spec) == 0.00
    assert voucher_amount_for(-50.0,  spec) == -50.00  # cap is min(deposit, max)


# ─── Catalog discoverability helpers (G-3) ─────────────────────────────────


def test_catalog_codes_helper_returns_tuple_of_codes() -> None:
    from winin_worker.promo_catalog import catalog_codes, catalog_size
    codes = catalog_codes()
    assert isinstance(codes, tuple)
    assert "FTDM2026" in codes
    assert catalog_size() == len(codes)
    assert catalog_size() >= 1   # at least the seeded entry


def test_catalog_helpers_match_dict() -> None:
    from winin_worker.promo_catalog import catalog_codes
    assert set(catalog_codes()) == {spec.code for spec in WININ_PROMO_CATALOG.values()}
