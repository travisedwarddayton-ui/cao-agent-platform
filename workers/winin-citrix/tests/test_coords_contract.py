"""Contract test: the atlas-emitted production coords (iwcs-coords.prod.json)
satisfy every subgraph's needs.

This is the safety net for G3 (coord adoption) + the G5 key-collision fix. It runs
import-light (json only) and catches drift between what `scripts/emit_coords.py`
produces and what deposit/search/voucher actually read from the flat coords file
that all three load via `iwcs_calibrate.load_coords`.

If someone re-emits coords after an IWCS release and a key goes missing, lands at
(0,0), or the deposit/voucher Reason coords collide again, this fails loudly
instead of the RPA clicking the wrong pixel at runtime.
"""
from __future__ import annotations

import json
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROD = ROOT / "docs" / "sportsbook" / "iwcs-coords.prod.json"

# Keys each subgraph reads (kept in lockstep with the subgraph coord dicts).
DEPOSIT_KEYS = {
    "wallet_tab", "adjust_balance_item", "transaction_class_dropdown",
    "transaction_type_dropdown", "amount_input", "external_ref_input",
    "reason_input", "adjust_account_button",
}
SEARCH_KEYS = {"quick_search_box", "result_row1_open"}
VOUCHER_KEYS = {
    "profile_nav", "manage_vouchers_item", "add_new_button", "voucher_type_dropdown",
    "original_amount_input", "description_input", "voucher_reason_input", "save_button",
}


@pytest.fixture(scope="module")
def coords():
    assert PROD.exists(), f"emit coords first: python scripts/emit_coords.py ({PROD})"
    return json.loads(PROD.read_text())


def _pt(coords, key):
    v = coords.get(key)
    assert v is not None, f"missing coord key: {key!r}"
    assert isinstance(v, list) and len(v) == 2, f"{key!r} is not an (x,y) pair: {v!r}"
    return tuple(v)


@pytest.mark.parametrize("key", sorted(DEPOSIT_KEYS | SEARCH_KEYS | VOUCHER_KEYS))
def test_every_key_present_and_nonzero(coords, key):
    """Every clickable/typable key exists and is not the (0,0) placeholder that
    would xdotool-click the top-left corner."""
    x, y = _pt(coords, key)
    assert (x, y) != (0, 0), f"{key!r} is the (0,0) placeholder — not calibrated"
    assert 0 < x < 1920 and 0 < y < 1080, f"{key!r}={x,y} out of the 1920x1080 viewport"


def test_deposit_uses_financial_adjustment_layout(coords):
    """The deposit path is class=Financial adjustment, whose form drops the
    Bank-account row → amount/submit sit ~25px higher than the Payment layout.
    Lock those exact positions so a Payment-layout regression can't slip in."""
    assert _pt(coords, "amount_input") == (433, 324), \
        "amount must be the Financial-adjustment 'Amount to be credited' row"
    assert _pt(coords, "adjust_account_button") == (382, 516)


def test_reason_key_collision_resolved(coords):
    """deposit and voucher both load this one flat file; their Reason fields are
    at different screen positions and MUST use distinct keys."""
    assert "reason_input" in coords and "voucher_reason_input" in coords
    assert _pt(coords, "reason_input") != _pt(coords, "voucher_reason_input")


def test_matches_subgraph_default_key_sets():
    """The emitter's key set stays in lockstep with what each subgraph declares,
    so a rename on one side can't silently drift from the other."""
    import sys
    src = str(ROOT / "src")
    if src not in sys.path:
        sys.path.insert(0, src)
    from winin_worker.voucher_subgraph import VOUCHER_DEFAULT_COORDS
    from winin_worker.search_subgraph import SEARCH_DEFAULT_COORDS
    assert set(VOUCHER_DEFAULT_COORDS) == VOUCHER_KEYS
    assert SEARCH_KEYS <= set(SEARCH_DEFAULT_COORDS)


# ─── G7: read-region calibration status ──────────────────────────────────────


def test_regions_uncalibrated_and_fail_closed(coords):
    """G7 offline: the emitter records the region live-calibration checklist but
    emits NO fabricated rectangles. Every rpa_read REGION_KEY must appear in the
    _meta.regions_todo checklist, and NO `*_region` 4-tuple may be present yet —
    so load_regions() yields none and every deterministic read fails closed until
    a supervised live pass measures the tight boxes."""
    import sys
    src = str(ROOT / "src")
    if src not in sys.path:
        sys.path.insert(0, src)
    from winin_worker.rpa_read import REGION_KEYS

    meta = coords.get("_meta", {})
    assert "UNCALIBRATED" in (meta.get("regions_status") or ""), \
        "regions must be flagged UNCALIBRATED until a live pass"
    todo = meta.get("regions_todo") or {}
    missing = [k for k in REGION_KEYS if k not in todo]
    assert not missing, f"regions_todo is missing live-calibration hints for: {missing}"

    # No fabricated rectangles: the reader must find nothing to trust yet.
    region_tuples = [k for k in coords if k.endswith("_region")]
    assert region_tuples == [], f"unexpected fabricated region rects emitted: {region_tuples}"


def test_any_future_region_rect_is_well_formed(coords):
    """Guard for when live calibration DOES add `*_region` rects: each must be an
    ordered 4-tuple inside the viewport (x1<x2, y1<y2). Passes trivially today
    (no rects), fails loudly if a malformed rectangle is ever committed."""
    for k, v in coords.items():
        if not k.endswith("_region"):
            continue
        assert isinstance(v, list) and len(v) == 4, f"{k!r} is not an [x1,y1,x2,y2] rect: {v!r}"
        x1, y1, x2, y2 = v
        assert 0 <= x1 < x2 <= 1920 and 0 <= y1 < y2 <= 1080, f"{k!r}={v} not an ordered in-viewport rect"
