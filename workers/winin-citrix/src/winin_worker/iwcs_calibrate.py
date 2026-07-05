"""IWCS coordinate calibration utility.

The deposit subgraph (deposit_subgraph.py) is deterministic xdotool against
known UI coordinates. This script discovers those coordinates ONCE — using
a single vision-agent call against a screenshot of IWCS in a known state —
and persists them to ``/etc/winin-worker/iwcs-coords.json`` (path
overridable via ``WININ_IWCS_COORDS_PATH``).

When to re-run:
  • Initial deployment on a new sidecar VM (cold IWCS, no coords yet).
  • After IGT publishes a new IWCS release that may have moved UI elements.
  • If the subgraph starts failing at verify_form_visible (UI drift signal).

Usage:
  # On the sidecar VM, with IWCS warm via /iwcs-full-login first.
  python -m winin_worker.iwcs_calibrate

The script:
  1. Reads a screenshot of the current Xvfb display (IWCS must be on
     Customer details with a customer loaded).
  2. Asks Claude to identify the center pixel of every UI element the
     subgraph needs to interact with.
  3. Writes the dict to disk as JSON.
  4. Prints a summary so the operator can sanity-check.

The single vision call here is the AMORTIZED cost — every deposit forever
after uses these coords for free.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from pathlib import Path

# NB: VisionAgent / XvfbPage are imported lazily inside calibrate() — the vision
# chain pulls in `anthropic`, and `load_coords` (called by every subgraph on
# import) must NOT drag that in. Keeping them out of the module top keeps the
# coord-load path import-light and vision-free (WININ_READ_BACKEND=rpa_clipboard).

log = logging.getLogger(__name__)


# Default location for the persisted coords JSON.
COORDS_PATH = Path(os.environ.get(
    "WININ_IWCS_COORDS_PATH",
    "/etc/winin-worker/iwcs-coords.json",
))


# The set of UI elements the deposit subgraph clicks / types into.
# Keep in sync with deposit_subgraph.DEFAULT_COORDS.
REQUIRED_KEYS = [
    "wallet_tab",
    "adjust_balance_item",
    "transaction_class_dropdown",
    "transaction_type_dropdown",
    "amount_input",
    "reason_input",
    "external_ref_input",
    "adjust_account_button",
]

# Selection RECTANGLES for the deterministic clipboard read backend
# (rpa_read.py). Each is [x1,y1,x2,y2] drag-select bounds around the *value*
# text so a Ctrl+C copies exactly that value via Citrix clipboard redirection.
# Optional per read — an uncalibrated region makes that read fail closed rather
# than guess. Keep in sync with rpa_read.REGION_KEYS.
REGION_KEYS = [
    "balance_region",
    "customer_name_region",
    "page_title_region",
    "submit_button_region",
    "tx_class_value_region",
    "tx_type_value_region",
    "balance_after_region",
    "confirmation_region",
    "ledger_ref_region",
    "error_region",
]

_REGION_DESCRIPTIONS = {
    "balance_region": "the trading-balance VALUE on the customer banner (tight box around just the number).",
    "customer_name_region": "the customer's full name text on the banner.",
    "page_title_region": "the orange page-heading text below the sub-nav (e.g. 'Adjust Balance').",
    "submit_button_region": "the primary submit button's label text (e.g. 'Adjust account').",
    "tx_class_value_region": "the Transaction class dropdown's currently-selected VALUE text.",
    "tx_type_value_region": "the Transaction type dropdown's currently-selected VALUE text.",
    "balance_after_region": "the trading-balance VALUE after a submit (same place as balance_region on this layout — return the same box if unchanged).",
    "confirmation_region": "the success/confirmation banner text area (return x1=y1=x2=y2=-1 if no such banner exists on this layout).",
    "ledger_ref_region": "the journal/transaction reference text (e.g. 'JO-86021') on the post-submit view; -1s if not shown on this layout.",
    "error_region": "the red error-banner text area; -1s if not present on this layout.",
}


def _region_schema_entry(desc: str) -> dict:
    return {
        "type": "object",
        "properties": {
            "x1": {"type": "integer"}, "y1": {"type": "integer"},
            "x2": {"type": "integer"}, "y2": {"type": "integer"},
        },
        "required": ["x1", "y1", "x2", "y2"],
        "description": (
            f"Drag-select rectangle (top-left x1,y1 → bottom-right x2,y2) around "
            f"{desc} Return x1=y1=x2=y2=-1 if this element is absent on this IWCS variant."
        ),
    }


_CALIBRATION_SCHEMA = {
    "type": "object",
    "properties": {
        "wallet_tab": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Wallet' tab in the IWCS sub-navigation bar (Search | Profile | Wallet | Products | Logs).",
        },
        "adjust_balance_item": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Adjust Balance' menu item inside the Wallet dropdown when the dropdown is open.",
        },
        "transaction_class_dropdown": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Transaction class' dropdown on the Adjust Balance form.",
        },
        "transaction_type_dropdown": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Transaction type' dropdown on the Adjust Balance form.",
        },
        "amount_input": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Amount to be credited' input on the Adjust Balance form.",
        },
        "reason_input": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Reason' input on the Adjust Balance form.",
        },
        "external_ref_input": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'External reference' input on the Adjust Balance form. If this field is not visible on this IWCS variant, return x=-1, y=-1.",
        },
        "adjust_account_button": {
            "type": "object",
            "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
            "required": ["x", "y"],
            "description": "Center of the 'Adjust account' submit button on the Adjust Balance form.",
        },
    },
    "required": REQUIRED_KEYS,
    "additionalProperties": False,
}

# Fold the read-region rectangles into the calibration schema so a single live
# calibration pass emits both click points and select rectangles.
for _rk in REGION_KEYS:
    _CALIBRATION_SCHEMA["properties"][_rk] = _region_schema_entry(
        _REGION_DESCRIPTIONS[_rk]
    )
_CALIBRATION_SCHEMA["required"] = REQUIRED_KEYS + REGION_KEYS


def _calibration_goal() -> str:
    return (
        "You are calibrating UI element coordinates for an IWCS automation "
        "subgraph. Look at the current screenshot of the IWCS canvas "
        "(rendered via Citrix wfica on Xvfb at 1920×1080). The customer is "
        "loaded on the Customer details view (Profile tab).\n\n"
        "For EACH of the following UI elements, identify the (x, y) pixel "
        "coordinates of the CENTER of the clickable region. Use the click "
        "tool to inspect / hover if you need to confirm a region — but "
        "do NOT change form state (no typing, no actual clicks on buttons "
        "that would navigate). Use the screenshot you have to read off "
        "coordinates directly.\n\n"
        "If the Wallet dropdown is currently closed, hover over the Wallet "
        "tab once to open it, screenshot, then locate the Adjust Balance "
        "menu item. Move cursor back to a neutral position after.\n\n"
        "If the Adjust Balance FORM is not currently open, you'll need to "
        "open it briefly to identify the form-field coordinates: "
        "Transaction class / type dropdowns, Amount input, Reason input, "
        "External reference input (if present), and the Adjust account "
        "button. Cancel out of the form after.\n\n"
        "Return the dict in done() with one (x, y) pair per clickable element. "
        "If an element is not visible on this IWCS variant (e.g. External "
        "reference field is absent), return (x=-1, y=-1) for that key.\n\n"
        "ADDITIONALLY, for the deterministic clipboard read backend, return a "
        "drag-select RECTANGLE (x1,y1 top-left → x2,y2 bottom-right) tightly "
        "bounding the TEXT VALUE for each *_region key (balance value, customer "
        "name, page title, submit-button label, dropdown selected values, "
        "post-submit balance, confirmation banner, ledger reference, error "
        "banner). The rectangle is what a mouse would drag over to highlight "
        "exactly that text so Ctrl+C copies it. Keep the box tight around the "
        "value only (avoid neighbouring labels). For any region whose element "
        "is absent on this layout, return x1=y1=x2=y2=-1."
    )


def calibrate(output_path: Path = COORDS_PATH) -> dict[str, tuple[int, int]]:
    """Run the calibration once. Returns the discovered coords dict."""
    from .vision_agent import VisionAgent   # lazy: keeps load_coords import-light
    from .xvfb_page import XvfbPage
    page = XvfbPage(display=":99", viewport=(1920, 1080))
    titles = page.list_windows()
    iwcs_visible = any("Integrated Wallet" in t for t in titles)
    if not iwcs_visible:
        raise RuntimeError(
            f"IWCS not visible on Xvfb (windows={titles}). "
            f"Run /iwcs-full-login first to warm the session."
        )

    agent = VisionAgent(
        model=os.environ.get("WININ_CALIBRATE_MODEL", "claude-opus-4-7"),
        effort="high",
        max_steps=int(os.environ.get("WININ_CALIBRATE_MAX_STEPS", "60")),
    )
    result = agent.run(
        page=page,
        goal=_calibration_goal(),
        result_schema=_CALIBRATION_SCHEMA,
        read_only=False,        # may need to open dropdown briefly
        initial_screenshot=True,
    )

    # Normalise + persist. Point coords (2-tuple) + read regions (4-tuple) share
    # one JSON so deposit_subgraph (clicks) and rpa_read (clipboard reads) both
    # load from it.
    coords: dict[str, tuple[int, int]] = {}
    for key in REQUIRED_KEYS:
        entry = result.result.get(key) or {}
        coords[key] = (int(entry.get("x", -1)), int(entry.get("y", -1)))

    regions: dict[str, tuple[int, int, int, int]] = {}
    for key in REGION_KEYS:
        entry = result.result.get(key) or {}
        rect = (
            int(entry.get("x1", -1)), int(entry.get("y1", -1)),
            int(entry.get("x2", -1)), int(entry.get("y2", -1)),
        )
        # Only persist rectangles that were actually found (all coords ≥ 0 and
        # non-degenerate). A skipped region is simply absent → its read fails
        # closed rather than selecting a bogus box.
        if all(v >= 0 for v in rect) and rect[2] > rect[0] and rect[3] > rect[1]:
            regions[key] = rect

    payload: dict[str, list[int]] = {k: list(v) for k, v in coords.items()}
    payload.update({k: list(v) for k, v in regions.items()})

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, indent=2))
    print(f"[calibrate] wrote {output_path}")
    for k, (x, y) in coords.items():
        marker = "  " if (x > 0 and y > 0) else " ⚠ "
        print(f"{marker}{k:30s} = ({x:4d}, {y:4d})")
    print("[calibrate] read regions (deterministic clipboard backend):")
    for k in REGION_KEYS:
        if k in regions:
            print(f"   {k:26s} = {regions[k]}")
        else:
            print(f" ⚠ {k:26s} = (not found / skipped — read fails closed)")
    return coords


def load_coords(path: Path = COORDS_PATH) -> dict[str, tuple[int, int]] | None:
    """Load persisted CLICK-POINT coords. Returns None when the file doesn't
    exist — the subgraph falls back to its DEFAULT_COORDS (placeholder) and the
    operator must run calibrate()/emit_coords first.

    Robust to the full coords-file shape: the emitted file also carries a
    ``_meta`` dict and (once live-calibrated) ``*_region`` 4-tuples. We return
    ONLY the 2-element point keys and silently skip everything else — a naive
    ``v[0]/v[1]`` over every key would KeyError on ``_meta`` and, being caught by
    the subgraphs' defensive load, would drop EVERY real coord back to the (0,0)
    placeholder (fail-closed, but the file would be effectively unusable)."""
    if not path.exists():
        return None
    raw = json.loads(path.read_text())
    out: dict[str, tuple[int, int]] = {}
    for k, v in raw.items():
        if k == "_meta" or not isinstance(v, (list, tuple)) or len(v) != 2:
            continue  # metadata, region rects (len 4), or malformed → not a point
        try:
            out[k] = (int(v[0]), int(v[1]))
        except (TypeError, ValueError):
            continue
    return out


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        calibrate()
    except Exception as e:
        print(f"calibration failed: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
