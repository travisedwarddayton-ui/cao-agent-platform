"""Vision-free read-region calibration — derive + self-verify the rpa_clipboard
drag-select rectangles from the committed atlas screenshots (1920×1080, runtime
resolution), then prove the PRODUCTION reader passes with them.

Needs the `tesseract` binary (build/setup tool); skips cleanly without it.
"""
from __future__ import annotations

import pathlib
import shutil
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = str(ROOT / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

SCREENS = ROOT / "docs" / "sportsbook" / "atlas-screens"

pytestmark = pytest.mark.skipif(
    shutil.which("tesseract") is None or not SCREENS.exists(),
    reason="needs the tesseract binary + committed atlas screenshots",
)

from winin_worker.region_calibration import (  # noqa: E402
    LIVE_ONLY,
    LIVE_REGION_SPECS,
    build_calibration_graph,
    calibrate_regions,
    ocr_words,
    _read_back,
)


@pytest.fixture(scope="module")
def calib():
    return calibrate_regions(SCREENS)


OFFLINE_KEYS = {
    "page_title_region", "submit_button_region", "tx_class_value_region",
    "tx_type_value_region", "balance_region", "balance_after_region",
    "voucher_header_region", "voucher_save_button_region",
    "voucher_type_value_region", "voucher_description_value_region",
}


def test_all_offline_regions_derived_and_self_verified(calib):
    """Every offline-derivable region (deposit + voucher) self-verifies (reads
    back its expected value through the production parser)."""
    got = set(calib["regions"])
    assert OFFLINE_KEYS <= got, f"missing self-verified regions: {OFFLINE_KEYS - got}"
    for r in calib["results"]:
        if r["key"] in OFFLINE_KEYS:
            assert r["verified"], f"{r['key']} failed self-verify: {r.get('read_back')!r}"


def test_regions_are_well_formed_and_in_viewport(calib):
    for k, (x1, y1, x2, y2) in calib["regions"].items():
        assert 0 <= x1 < x2 <= 1920 and 0 <= y1 < y2 <= 1080, f"{k}={x1,y1,x2,y2} malformed"


def test_tx_type_box_wide_enough_for_the_long_mfcm_value(calib):
    """The selected-type <select> is content-sized; the box was derived from the
    short 'MPCM…' shown value but must fit the ~270px 'MFCM: Top up…' at runtime,
    while staying left of the read-only balance panel (x≈709)."""
    x1, _, x2, _ = calib["regions"]["tx_type_value_region"]
    assert x2 - x1 >= 270, f"tx_type box only {x2 - x1}px — would clip the MFCM value"
    assert x2 <= 709, f"tx_type box x2={x2} reaches into the right balance panel"


def test_balance_after_equals_balance_box(calib):
    assert calib["regions"]["balance_after_region"] == calib["regions"]["balance_region"]


def test_remaining_regions_flagged_live(calib):
    """The 4 grounded banner regions are ARMED (processed by the harness, reported as
    awaiting the live capture when its frame is absent — NOT silently derived), and the
    2 unobserved rejection banners stay operator-supplied. Never both live and derived."""
    # Residual = the rejection banners (no observed anchor — NEVER ASSUME) + the
    # Balance-history table (operator drag-selects; parser is header-driven, not golden).
    assert set(LIVE_ONLY) == {"error_region", "voucher_error_region",
                              "balance_history_list_region", "search_results_region"}
    assert set(calib["live_only"]) & set(calib["regions"]) == set()   # never both

    # Offline (no live frames present), the 4 grounded live specs are reported as
    # awaiting capture — armed, not fabricated, not silently derived.
    live_keys = {s["key"] for s in LIVE_REGION_SPECS}
    awaiting = {r["key"] for r in calib["results"]
                if r["key"] in live_keys and "awaiting live capture" in (r.get("reason") or "")}
    assert awaiting == live_keys
    assert live_keys & set(calib["regions"]) == set()   # not derived without the frame


def test_production_reader_passes_with_derived_regions(calib):
    """End-to-end: drive the real RPAClipboardReader with the derived regions +
    a screenshot-OCR-backed copy function. The deposit form-visible gate and the
    balance read must pass — i.e. the deposit read path is unblocked."""
    from winin_worker.rpa_read import RPAClipboardReader

    words = ocr_words(SCREENS / "deposit-txntype-financial-adjustment.png")
    reader = RPAClipboardReader(
        regions=calib["regions"],
        copy_region_fn=lambda display, rect: (_read_back(words, list(rect)) or None),
        copy_field_fn=lambda display, point: "",
    )
    assert reader.available()
    form = reader.read_form_state(None)
    assert form.ok and form.fields["form_visible"] is True
    assert form.fields["page_title"] == "Adjust Balance"
    assert form.fields["submit_button_label"] == "Adjust account"
    assert form.fields["transaction_class_value"] == "Financial adjustment"
    bal = reader.read_balance(None)
    assert bal.ok and bal.fields["balance"] == 8.28


# ─── LangGraph wrapper (regression: _CalState must declare its channels) ───────
#
# The graph state was a bare `dict` subclass, which declares zero LangGraph
# channels, so the `screens_dir` / `coords_path` inputs were dropped and
# derive_and_verify raised KeyError('screens_dir') — the graph could not run at
# all. These exercise the wrapper end-to-end so that regresses loudly.


def test_calibration_graph_runs_end_to_end_and_persists(tmp_path):
    out = tmp_path / "coords.json"
    final = build_calibration_graph().invoke(
        {"screens_dir": str(SCREENS), "coords_path": str(out)})
    # Ran without KeyError, verified the offline regions, flagged the live ones.
    assert OFFLINE_KEYS.issubset(set(final["regions"]))
    assert set(final["live_only"]) == set(LIVE_ONLY)
    assert final.get("error") is None
    assert final.get("persisted") is True
    # persist() actually wrote the merged coords file.
    import json
    written = json.loads(out.read_text())
    assert OFFLINE_KEYS.issubset(set(written))


def test_calibration_graph_threads_screens_dir_input():
    # The exact V1 failure: an undeclared input channel is silently dropped.
    # A bad screens_dir must surface as a real error, NOT KeyError('screens_dir').
    with pytest.raises(Exception) as ei:
        build_calibration_graph().invoke(
            {"screens_dir": "/nonexistent/screens", "coords_path": ""})
    assert "screens_dir" not in str(ei.value)   # not dropped → not a KeyError on the input


def test_calibration_graph_fails_closed_on_unreadable_screens(tmp_path):
    # A screens dir missing the expected images makes the OCR step fail loud
    # (tesseract cannot read the file) — persist never runs, so NO zero/garbage
    # coords file is written. Fail-closed, never a silent "done".
    out = tmp_path / "coords.json"
    empty = tmp_path / "empty_screens"
    empty.mkdir()
    with pytest.raises(Exception):
        build_calibration_graph().invoke(
            {"screens_dir": str(empty), "coords_path": str(out)})
    assert not out.exists()
