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


# The 10 regions derivable offline from the atlas screenshots (region_calibration).
OFFLINE_REGIONS = {
    "page_title_region", "submit_button_region", "tx_class_value_region",
    "tx_type_value_region", "balance_region", "balance_after_region",
    "voucher_header_region", "voucher_save_button_region",
    "voucher_type_value_region", "voucher_description_value_region",
}
# The 2 customer-name regions: NOT derivable from the redacted repo atlas, but
# calibrated 2026-07-05 from the unredacted local-only census frames (derive +
# crop-and-read-back verified). Present in prod, out of the todo list.
NAME_REGIONS = {"customer_name_region", "voucher_customer_name_region"}
# The 6 that only render after a mutating action (post-submit banners) — still live-only.
LIVE_REGIONS = {
    "confirmation_region", "ledger_ref_region", "error_region",
    "voucher_confirmation_region", "voucher_ref_region", "voucher_error_region",
    "balance_history_list_region",   # Tier-3 reconcile source (operator drag-selects live)
    "search_results_region",         # customer-search result-set gate (operator drag-selects live)
}


def test_offline_regions_calibrated_and_self_verified(coords):
    """G7: the 10 atlas-derivable regions + the 2 name regions (calibrated from the
    unredacted local frames) are present as well-formed rects. The 6 live-only
    banner regions are NOT fabricated — they stay in the _meta.regions_todo
    checklist and their reads fail closed until the supervised live pass."""
    import sys
    src = str(ROOT / "src")
    if src not in sys.path:
        sys.path.insert(0, src)
    from winin_worker.rpa_read import REGION_KEYS

    present = {k for k in coords if k.endswith("_region")}
    assert OFFLINE_REGIONS <= present, f"missing calibrated regions: {OFFLINE_REGIONS - present}"
    assert NAME_REGIONS <= present, f"missing name regions: {NAME_REGIONS - present}"

    meta = coords.get("_meta", {})
    todo = meta.get("regions_todo") or {}
    for k in NAME_REGIONS:
        assert k not in todo, f"{k} is calibrated — must be out of the todo checklist"
    for k in LIVE_REGIONS:
        assert k not in present, f"{k} only renders live — must NOT be fabricated offline"
        assert k in todo, f"{k} must stay in the live-calibration checklist"

    assert OFFLINE_REGIONS | NAME_REGIONS | LIVE_REGIONS == set(REGION_KEYS)   # 10 + 2 + 8 == all 20


def test_offline_region_rects_are_well_formed(coords):
    """Every calibrated `*_region` is an ordered 4-tuple inside the viewport, and
    the tx_type box is wide enough for the long MFCM value without reaching the
    read-only balance panel (x≈709)."""
    for k in OFFLINE_REGIONS | NAME_REGIONS:
        v = coords[k]
        assert isinstance(v, list) and len(v) == 4, f"{k} not a rect: {v!r}"
        x1, y1, x2, y2 = v
        assert 0 <= x1 < x2 <= 1920 and 0 <= y1 < y2 <= 1080, f"{k}={v} malformed"
    tx = coords["tx_type_value_region"]
    assert tx[2] - tx[0] >= 270 and tx[2] <= 709, f"tx_type box {tx} unsafe width"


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


# ─── Name-region width, and WHICH file ships (2026-08-03) ────────────────────
#
# The deployed region was [211, 643, 292, 655] — 81px, roughly 12 characters.
# All 46 IWCS name reads ever stored in winin_customers are <= 13 chars, none
# above 14. Human names do not distribute like that; that is the shape of a
# fixed-width crop. It made the OCR emit "Heriberto Sa:" for "Heriberto
# Santiago" — the trailing colon is the left half of an 'n' sliced by the crop
# edge, not OCR noise.
#
# Measured on a live capture, same image and tesseract, varying ONLY the rect:
#     x2=292  ( 81px)  "Heriberto Sa!"                 truncated
#     x2=331  (120px)  "Heriberto Santiago"            first clean
#     x2=451  (240px)  "Heriberto Santiago"            last clean
#     x2=491  (280px)  "Heriberto Santiago qT"         bleed begins
#     x2=611  (400px)  "... Taxpayer Identification"   next field
# Safe window x2 in [331, 451]; 420 sits mid-band with margin on both sides.
#
# WHY IT SURVIVED BEING WRITTEN DOWN. OPERATING_STATE_20260728.md already
# recorded "the calibrated name region truncated it to Johnny Alexander Cancel"
# and it was never fixed — because this contract file only ever validated
# iwcs-coords.prod.json, while the RUNTIME reads
# /etc/winin-worker/iwcs-coords.json, deployed from iwcs-coords.json. Two files,
# two different rects, and the suite guarded the one that does not ship. These
# tests cover the shipping file.
#
# NO IMAGE FIXTURE. The capture carries a real customer's name, DOB, address,
# email and taxpayer id; unredacted IWCS frames are local-only and must not
# reach the repo. This asserts the geometry the measurement established.

SHIPPING = ROOT / "docs" / "sportsbook" / "iwcs-coords.json"
NAME_REGION_KEYS = {"customer_name_region", "voucher_customer_name_region"}
NAME_REGION_MIN_WIDTH = 120   # below this, real names truncate (measured)
NAME_REGION_MAX_X2    = 460   # beyond this, the Taxpayer field bleeds in


def _regions(path, keys):
    """Every (key, rect) under `keys`, at any nesting depth."""
    found = {}
    def walk(o):
        if isinstance(o, dict):
            for k, v in o.items():
                if k in keys and isinstance(v, list) and len(v) == 4:
                    found[k] = v
                else:
                    walk(v)
        elif isinstance(o, list):
            for i in o:
                walk(i)
    walk(json.loads(pathlib.Path(path).read_text()))
    return found


def test_shipping_coords_file_exists():
    # The file the runtime actually uses, via /etc/winin-worker/iwcs-coords.json.
    assert SHIPPING.exists(), f"shipping coords missing: {SHIPPING}"


def test_shipping_name_regions_are_wide_enough_for_real_names():
    regions = _regions(SHIPPING, NAME_REGION_KEYS)
    assert regions, "no name regions found in the shipping coords"
    for key, rect in regions.items():
        width = rect[2] - rect[0]
        assert width >= NAME_REGION_MIN_WIDTH, (
            f"{key} is {width}px {rect}; names over ~12 chars truncate. "
            "Measured: 81px gave 'Heriberto Sa!' for 'Heriberto Santiago'."
        )


def test_shipping_name_regions_do_not_reach_the_next_field():
    for key, rect in _regions(SHIPPING, NAME_REGION_KEYS).items():
        assert rect[2] <= NAME_REGION_MAX_X2, (
            f"{key} extends to x2={rect[2]}; at x2>=491 the Taxpayer "
            "Identification field bleeds in ('Heriberto Santiago qT')."
        )
