"""Regression tests for iwcs_calibrate.load_coords — the CLICK-POINT loader that
every subgraph calls on import.

Guards two properties that were previously broken:
  1. Import-lightness: importing the module (hence load_coords) must NOT require
     the vision chain (`anthropic`). VisionAgent/XvfbPage are lazy-imported inside
     calibrate() only.
  2. Robust parsing: the emitted coords file carries a `_meta` dict and (once
     live-calibrated) `*_region` 4-tuples. A naive ``{k: (v[0], v[1]) ...}`` over
     every key KeyErrors on `_meta`; caught by the subgraphs' defensive load, that
     dropped EVERY real coord to the (0,0) placeholder — i.e. the emitted file was
     effectively unusable. load_coords must skip non-point keys and still return
     the real click points.
"""
from __future__ import annotations

import json
import pathlib

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
import sys
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.iwcs_calibrate import load_coords  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROD = ROOT / "docs" / "sportsbook" / "iwcs-coords.prod.json"


def test_loads_emitted_prod_file_skipping_meta():
    """The real emitted file (with _meta) loads to click points — no crash, no
    _meta leaking through as a coord."""
    coords = load_coords(PROD)
    assert coords, "load_coords returned nothing for the emitted prod file"
    assert "_meta" not in coords
    # a handful of representative point keys from each leg
    assert coords["amount_input"] == (433, 324)
    assert coords["profile_nav"] == (113, 128)
    assert coords["quick_search_box"] == (168, 317)
    # every returned value is an (int,int) 2-tuple
    for k, v in coords.items():
        assert isinstance(v, tuple) and len(v) == 2 and all(isinstance(n, int) for n in v), f"{k}={v!r}"


def test_skips_meta_and_region_rects(tmp_path):
    """Given a file mixing _meta, a region 4-tuple, and a point 2-tuple, only the
    point comes back."""
    p = tmp_path / "coords.json"
    p.write_text(json.dumps({
        "_meta": {"regions_status": "UNCALIBRATED", "viewport": [1920, 1080]},
        "amount_input": [433, 324],
        "balance_region": [10, 20, 30, 40],   # 4-tuple region → not a click point
        "garbled": "nope",
    }))
    coords = load_coords(p)
    assert coords == {"amount_input": (433, 324)}


def test_missing_file_returns_none(tmp_path):
    assert load_coords(tmp_path / "does-not-exist.json") is None
