"""Vision-free READ-REGION calibration — derive the rpa_clipboard drag-select
rectangles from screenshots via OCR-with-geometry, and SELF-VERIFY each one
before trusting it.

Why this exists
===============
The prod read backend (rpa_clipboard) copies a value by drag-selecting a tight
rectangle and Ctrl+C. Those rectangles were empty placeholders → every read
failed closed. Measuring them "live by eyeball" was the assumed path; it isn't
necessary. The atlas screenshots in docs/sportsbook/atlas-screens/*.png were
captured on the SAME headless Xvfb :99 at 1920×1080 the RPA runs on, so we can
DERIVE the rectangles from them offline:

  1. OCR the screenshot with word-level geometry (tesseract TSV → per-word boxes).
  2. For each region, anchor on a known label/value and compute a tight bbox
     around the VALUE text (label-anchored value extraction).
  3. SELF-VERIFY (the gate): take the OCR words whose centre falls inside the
     derived rectangle, join them, and run the PRODUCTION parser for that region
     (the same classify_/parse_/match_ functions rpa_read uses). A region is
     written ONLY if it reads back its expected value. A wrong/loose rectangle is
     refused, not trusted.

OCR is used only to DERIVE the geometry here (a build/setup step). At runtime the
rectangle is used by the deterministic clipboard drag-select — no OCR on the
money path. tesseract is the only external tool; no PIL / new pip deps.

Coverage (from the read-only atlas screenshots — see REGION_SPECS):
  offline-derivable now : page_title, submit_button, tx_class_value,
                          tx_type_value, balance, balance_after (= balance box)
  needs the live pass   : customer_name (banner value is PII-redacted in the
                          committed shots), confirmation / ledger_ref / error
                          (post-submit banners never rendered read-only) — the
                          SAME graph derives these from a live capture during the
                          supervised dry-run.
"""

from __future__ import annotations

import logging
import struct
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional, TypedDict

from .rpa_read import (  # import-light (→ ocr_read); no anthropic/langgraph
    TRANSACTION_CLASS,
    TRANSACTION_TYPE,
    _norm,
    classify_submit_text,
    classify_title_text,
    extract_error_text,
    extract_ledger_ref_text,
    extract_voucher_ref_text,
    match_canonical,
    parse_balance_text,
)

log = logging.getLogger(__name__)

VIEWPORT = (1920, 1080)
_PAD = 3   # px padding around a derived value bbox


# ─── OCR word geometry ────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Word:
    text: str
    x: int
    y: int
    w: int
    h: int
    conf: float

    @property
    def cx(self) -> float: return self.x + self.w / 2

    @property
    def cy(self) -> float: return self.y + self.h / 2

    @property
    def right(self) -> int: return self.x + self.w

    @property
    def bottom(self) -> int: return self.y + self.h


def ocr_words(image_path: str | Path) -> list[Word]:
    """Run tesseract in TSV mode and return confident word boxes."""
    r = subprocess.run(
        ["tesseract", str(image_path), "stdout", "tsv"],
        capture_output=True, text=True, timeout=120,
    )
    if r.returncode != 0:
        raise RuntimeError(f"tesseract failed on {image_path}: {r.stderr[:200]}")
    words: list[Word] = []
    for line in r.stdout.splitlines()[1:]:
        c = line.split("\t")
        if len(c) < 12:
            continue
        text = c[11].strip()
        if not text:
            continue
        try:
            conf = float(c[10])
            x, y, w, h = int(c[6]), int(c[7]), int(c[8]), int(c[9])
        except ValueError:
            continue
        if conf < 30:          # drop low-confidence noise; self-verify is the backstop
            continue
        words.append(Word(text, x, y, w, h, conf))
    return words


def png_size(path: str | Path) -> tuple[int, int]:
    """(width, height) from a PNG IHDR — stdlib only, no PIL."""
    with open(path, "rb") as f:
        head = f.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        return VIEWPORT
    w, h = struct.unpack(">II", head[16:24])
    return int(w), int(h)


# ─── geometry helpers ─────────────────────────────────────────────────────────


def _group_lines(words: list[Word], tol: int = 6) -> list[list[Word]]:
    lines: list[list[Word]] = []
    for w in sorted(words, key=lambda w: w.cy):
        placed = False
        for ln in lines:
            if abs(ln[0].cy - w.cy) <= tol:
                ln.append(w); placed = True; break
        if not placed:
            lines.append([w])
    return [sorted(ln, key=lambda w: w.x) for ln in lines]


def _in_band(words: list[Word], y_band: Optional[tuple[int, int]]) -> bool:
    if y_band is None:
        return True
    cy = sum(w.cy for w in words) / len(words)
    return y_band[0] <= cy <= y_band[1]


def _bbox(words: list[Word]) -> list[int]:
    x1 = min(w.x for w in words) - _PAD
    y1 = min(w.y for w in words) - _PAD
    x2 = max(w.right for w in words) + _PAD
    y2 = max(w.bottom for w in words) + _PAD
    return [max(0, x1), max(0, y1), min(VIEWPORT[0], x2), min(VIEWPORT[1], y2)]


def _text_of(words: list[Word]) -> str:
    return _norm(" ".join(w.text for w in sorted(words, key=lambda w: (round(w.cy / 6), w.x))))


# ─── derivation ───────────────────────────────────────────────────────────────


def _find_line(words: list[Word], needle: str, y_band=None) -> Optional[list[Word]]:
    """The first text line whose (normalised) join contains `needle`, within
    an optional y band."""
    n = _norm(needle).lower()
    for ln in _group_lines(words):
        if not _in_band(ln, y_band):
            continue
        if n in _norm(" ".join(w.text for w in ln)).lower():
            return ln
    return None


def derive_region(words: list[Word], spec: dict) -> Optional[list[int]]:
    """Compute the candidate rectangle for one region spec, or None."""
    line = _find_line(words, spec["find"], spec.get("y_band"))
    if not line:
        return None

    if spec["mode"] == "line":
        # Box the WHOLE banner line containing the anchor. The value (a journal id,
        # a V-ref, a balance) VARIES at runtime, so we bound the line and let the
        # production parser extract from whatever it copies — geometry is what we prove.
        return _bbox(line)

    if spec["mode"] == "phrase":
        # Keep only the tokens that belong to the expected phrase (drop the
        # label/asterisk/arrow chrome), optionally bounded to the form column.
        exp = {_norm(t).lower() for t in str(spec["expect"]).replace(":", " ").split()}
        x_max = spec.get("x_max")
        # strip trailing dropdown-arrow/punct glyphs only — NOT interior letters
        # (e.g. don't strip the leading 'v' off 'vouchers').
        sel = [w for w in line
               if _norm(w.text).lower().strip(":*-¥ ") in exp
               and (x_max is None or w.x < x_max)]
        return _bbox(sel) if sel else None

    if spec["mode"] == "value_right":
        # The value tokens sit to the right of the label on the same line.
        label = [w for w in line if _norm(w.text).lower().strip(":") in
                 {t.lower() for t in spec["find"].split()}]
        if not label:
            return None
        label_right = max(w.right for w in label)
        rest = [w for w in line if w.x >= label_right]
        if not rest:
            return None
        # Keep the real (alphanumeric) value tokens for the left/top/bottom; the
        # trailing dropdown-arrow glyph is dropped.
        val = [w for w in rest if any(c.isalnum() for c in w.text)] or rest
        if not val:
            return None
        rect = _bbox(val)
        # `right_bound`: a content-sized <select> grows with its option, so a box
        # fit to a SHORT shown value would clip a LONGER runtime value. Extend the
        # right edge to the form column's boundary (must fit the widest option,
        # must stay left of the read-only balance panel). The runtime select→
        # reread stays fail-closed if this is ever still too tight.
        if spec.get("right_bound"):
            rect[2] = min(VIEWPORT[0], int(spec["right_bound"]))
        return rect

    raise ValueError(f"unknown mode {spec['mode']!r}")


# ─── self-verification (the gate) ─────────────────────────────────────────────


def _read_back(words: list[Word], rect: list[int]) -> str:
    x1, y1, x2, y2 = rect
    inside = [w for w in words if x1 <= w.cx <= x2 and y1 <= w.cy <= y2]
    return _text_of(inside)


def verify_region(words: list[Word], rect: list[int], kind: str, expect: Any) -> tuple[bool, str]:
    """Read the derived rectangle back with the PRODUCTION parser and compare to
    the expected value. Returns (ok, read_back_text)."""
    text = _read_back(words, rect)
    if kind == "page_title":
        got: Any = classify_title_text(text)
    elif kind == "submit":
        got = classify_submit_text(text)
    elif kind == "canonical":
        # Verify the box bounds a coherent dropdown value: it must fuzzy-match the
        # literal SHOWN in the calibration screenshot. (At runtime the same box
        # reads whatever value is selected; geometry is what we're proving here.)
        got = match_canonical(text, expect)
    elif kind == "balance":
        got = parse_balance_text(text)
        return (got is not None and abs(float(got) - float(expect)) < 0.005), text
    elif kind == "ledger_ref":
        # A mis-placed box copies empty/chrome → parser returns None → FAIL CLOSED.
        # This geometry gate works for a runtime-VARYING id; if a ground-truth id is
        # supplied (operator/cross-ref) it tightens to equality.
        got = extract_ledger_ref_text(text)
        return (got is not None and (not expect or str(got) == str(expect))), text
    elif kind == "voucher_ref":
        got = extract_voucher_ref_text(text)
        return (got is not None and (not expect or str(got) == str(expect))), text
    elif kind == "error":
        # Presence gate: a real error banner copies a non-trivial string. Tightens to a
        # substring check when the operator supplies the expected reason.
        got = extract_error_text(text)
        ok = bool(got) and len(got.strip()) >= 4 and (not expect or str(expect).lower() in got.lower())
        return ok, text
    elif kind == "confirmation":
        # A success banner shows the new trading balance (readable → box is on target).
        # When a ground-truth amount is supplied, cross-check it.
        got = parse_balance_text(text)
        if expect not in (None, ""):
            try:
                return (got is not None and abs(float(got) - float(expect)) < 0.005), text
            except (TypeError, ValueError):
                return (bool(text) and str(expect).lower() in text.lower()), text
        return (got is not None), text
    else:
        raise ValueError(f"unknown verify kind {kind!r}")
    return (got == expect), text


# ─── region specs (grounded in the atlas screenshots) ─────────────────────────

_FINADJ = "deposit-txntype-financial-adjustment.png"   # fin-adjustment layout (class row)
_DEFAULT = "deposit-adjust-balance.png"                # default closed selects, clean
_VOUCHER = "voucher-issue-form.png"                    # Manage-vouchers Add-new form

REGION_SPECS: list[dict] = [
    {"key": "page_title_region",     "screen": _FINADJ, "mode": "phrase",
     "find": "adjust balance", "y_band": (120, 200), "x_max": 400,
     "kind": "page_title", "expect": "Adjust Balance"},
    {"key": "submit_button_region",  "screen": _FINADJ, "mode": "phrase",
     "find": "adjust account", "y_band": (490, 540), "x_max": 470,
     "kind": "submit", "expect": "Adjust account"},
    {"key": "tx_class_value_region", "screen": _FINADJ, "mode": "phrase",
     "find": "financial adjustment", "y_band": (255, 290),
     "kind": "canonical", "expect": TRANSACTION_CLASS},
    # Type-row Y is identical in Payment and fin-adjustment layouts (the removed
    # Bank-account row is BELOW it), so derive the type-value box from the clean
    # DEFAULT screenshot's closed select and extend it to the arrow so the longer
    # MFCM value fits at runtime. Verified here against the shown 'MPCM…' literal.
    {"key": "tx_type_value_region",  "screen": _DEFAULT, "mode": "value_right",
     "find": "transaction type", "y_band": (288, 312), "right_bound": 700,
     "kind": "canonical", "expect": "MPCM: Cheque withdrawal"},
    {"key": "balance_region",        "screen": _FINADJ, "mode": "value_right",
     "find": "trading balance", "y_band": (325, 345),
     "kind": "balance", "expect": 8.28},
    # ── Voucher leg (Manage-vouchers Add-new form) ──
    {"key": "voucher_header_region", "screen": _VOUCHER, "mode": "phrase",
     "find": "manage vouchers", "y_band": (135, 160), "x_max": 200,
     "kind": "page_title", "expect": "Manage vouchers"},
    {"key": "voucher_save_button_region", "screen": _VOUCHER, "mode": "phrase",
     "find": "save", "y_band": (560, 585), "x_max": 380,
     "kind": "canonical", "expect": "Save"},
    {"key": "voucher_type_value_region", "screen": _VOUCHER, "mode": "value_right",
     "find": "voucher type", "y_band": (378, 395), "right_bound": 900,
     "kind": "canonical", "expect": "$100.00 No-Sweat Welcome Free-Be"},
    {"key": "voucher_description_value_region", "screen": _VOUCHER, "mode": "value_right",
     "find": "description", "y_band": (424, 442), "right_bound": 900,
     "kind": "canonical", "expect": "No-Sweat Welcome Free-Be"},
]

# ── LIVE banner regions (the load-bearing gap) ────────────────────────────────
# These render only on a post-mutation page, so the atlas census never captured them.
# They are calibrated with THIS SAME harness during the supervised pass: the operator
# drops the three G7 capture frames into the screens dir (see
# docs/sportsbook/G7-live-capture-spec.md) and re-runs the graph. Each spec's anchor +
# parser are GROUNDED in golden_corpus (Journal posted. ID=N / Voucher created. V-N /
# the post-balance), so a derived box is committed ONLY if the production parser reads a
# well-formed value back out of it — a mis-placed box fails closed. `mode: "line"` boxes
# the whole banner line because the value varies at runtime; `expect: None` = format gate
# (tightens to equality/substring when the operator supplies a ground truth via expect).
_LIVE_A = "A-deposit-confirm.png"   # post Adjust-account success
_LIVE_B = "B-voucher-confirm.png"   # post voucher Save success
# (rejection frame `C-reject.png` covers error_region / voucher_error_region, but their
#  banner anchor text has NEVER been observed — the operator supplies find+expect at
#  capture; we refuse to fabricate it. They stay in LIVE_ONLY below.)

LIVE_REGION_SPECS: list[dict] = [
    {"key": "ledger_ref_region",          "screen": _LIVE_A, "mode": "line",
     "find": "journal posted",  "kind": "ledger_ref",   "expect": None},   # G10-T1
    {"key": "confirmation_region",        "screen": _LIVE_A, "mode": "line",
     "find": "trading balance", "kind": "confirmation",  "expect": None},
    {"key": "voucher_ref_region",         "screen": _LIVE_B, "mode": "line",
     "find": "voucher created", "kind": "voucher_ref",   "expect": None},
    {"key": "voucher_confirmation_region", "screen": _LIVE_B, "mode": "line",
     "find": "voucher created", "kind": "confirmation",  "expect": None},
]

# Residual regions the harness still CANNOT auto-verify: the two rejection banners have
# no observed anchor/format (never captured), so the operator must supply find+expect at
# capture time. NEVER ASSUME — we do not guess a red-banner's text.
LIVE_ONLY = {
    "error_region":         "deposit rejection banner — anchor/format never observed; operator supplies find+expect at capture",
    "voucher_error_region": "voucher rejection banner — anchor/format never observed; operator supplies find+expect at capture",
    "balance_history_list_region": "Balance-history TABLE rect — operator drag-selects the table (incl. header) live; parse_transaction_rows is header-driven, no golden self-verify",
    "search_results_region": "customer-search RESULTS list rect — operator drag-selects live; count_result_rows counts identifier rows, no golden self-verify",
}


# ─── orchestration (pure) ─────────────────────────────────────────────────────


def calibrate_regions(screens_dir: str | Path) -> dict[str, Any]:
    """Derive + self-verify every spec against the atlas screenshots. Returns
    {regions: {key:[x1,y1,x2,y2]}, results: [...], live_only: {...}}. Only
    VERIFIED regions appear in `regions` (fail-closed: a region that doesn't read
    back its expected value is reported, not written)."""
    screens_dir = Path(screens_dir)
    ocr_cache: dict[str, list[Word]] = {}
    regions: dict[str, list[int]] = {}
    results: list[dict] = []

    for spec in REGION_SPECS:
        screen = spec["screen"]
        if screen not in ocr_cache:
            ocr_cache[screen] = ocr_words(screens_dir / screen)
        words = ocr_cache[screen]
        rect = derive_region(words, spec)
        if rect is None:
            results.append({"key": spec["key"], "verified": False,
                            "reason": "anchor not found", "rect": None})
            continue
        ok, read_back = verify_region(words, rect, spec["kind"], spec["expect"])
        results.append({"key": spec["key"], "verified": ok, "rect": rect,
                        "read_back": read_back, "expect": spec["expect"]})
        if ok:
            regions[spec["key"]] = rect

    # balance_after is the same box as balance (post-submit repaint) — only if
    # balance itself verified.
    if "balance_region" in regions:
        regions["balance_after_region"] = list(regions["balance_region"])
        results.append({"key": "balance_after_region", "verified": True,
                        "rect": regions["balance_after_region"],
                        "reason": "= balance_region (same box after repaint)"})

    # LIVE banner regions: the SAME derive+verify gate, run only when the operator has
    # dropped the capture frame into the screens dir. Absent (the offline default) →
    # reported as awaiting capture, never a crash; present → self-verified + committed.
    for spec in LIVE_REGION_SPECS:
        path = screens_dir / spec["screen"]
        if not path.exists():
            results.append({"key": spec["key"], "verified": False,
                            "reason": f"awaiting live capture ({spec['screen']})", "rect": None})
            continue
        if spec["screen"] not in ocr_cache:
            ocr_cache[spec["screen"]] = ocr_words(path)
        words = ocr_cache[spec["screen"]]
        rect = derive_region(words, spec)
        if rect is None:
            results.append({"key": spec["key"], "verified": False,
                            "reason": f"anchor {spec['find']!r} not found in live capture",
                            "rect": None})
            continue
        ok, read_back = verify_region(words, rect, spec["kind"], spec.get("expect"))
        results.append({"key": spec["key"], "verified": ok, "rect": rect,
                        "read_back": read_back, "expect": spec.get("expect"),
                        "source": "live"})
        if ok:
            regions[spec["key"]] = rect

    return {"regions": regions, "results": results, "live_only": dict(LIVE_ONLY)}


def merge_regions_into_coords(coords_path: str | Path, regions: dict[str, list[int]]) -> dict:
    """Merge verified `*_region` rects into the flat coords JSON, preserving the
    _meta block and existing point keys. Updates _meta.regions_status and prunes
    calibrated keys out of the live checklist."""
    import json
    p = Path(coords_path)
    data = json.loads(p.read_text()) if p.exists() else {}
    data.update({k: list(v) for k, v in regions.items()})
    meta = data.setdefault("_meta", {})
    todo = dict(meta.get("regions_todo", {}))
    for k in regions:
        todo.pop(k, None)
    meta["regions_todo"] = todo
    remaining = sorted(todo)
    meta["regions_status"] = (
        f"{len(regions)} region(s) offline-derived + self-verified from the atlas "
        f"screenshots; {len(remaining)} still need the live pass: {remaining}"
        if remaining else
        f"all {len(regions)} regions calibrated"
    )
    p.write_text(json.dumps(data, indent=2))
    return data


# ─── LangGraph wrapper (derive → verify-gate → persist → report) ──────────────


class _CalState(TypedDict, total=False):
    """LangGraph state schema. MUST declare every key the nodes read or write —
    StateGraph builds one channel per annotation, and any key not declared here is
    dropped from the threaded state (a bare ``dict`` subclass declares none, which is
    why ``screens_dir`` never reached derive_and_verify and it KeyError'd)."""
    screens_dir: str      # input: dir of screenshots to OCR
    coords_path: str      # input: where persist() merges verified regions (empty → skip)
    regions:     dict     # {key: [x1,y1,x2,y2]} that self-verified
    results:     list     # per-spec verify results
    live_only:   dict     # regions that can't self-verify offline
    error:       Optional[str]
    persisted:   bool


def build_calibration_graph():
    """Compile the calibration pipeline as a LangGraph: ocr → derive+verify (gate)
    → persist → report. langgraph is imported lazily so the pure functions above
    unit-test without it."""
    from langgraph.graph import END, StateGraph

    def derive_and_verify(state: dict) -> dict:
        out = calibrate_regions(state["screens_dir"])
        state["regions"] = out["regions"]
        state["results"] = out["results"]
        state["live_only"] = out["live_only"]
        # Gate: refuse to persist if NOTHING verified (a broken OCR/tesseract
        # environment must not silently write zero regions and look "done").
        if not out["regions"]:
            state["error"] = "calibration: no region self-verified — refusing to persist"
        return state

    def persist(state: dict) -> dict:
        if state.get("error") or not state.get("coords_path"):
            return state
        merge_regions_into_coords(state["coords_path"], state["regions"])
        state["persisted"] = True
        return state

    def report(state: dict) -> dict:
        v = sorted(state.get("regions", {}))
        live = sorted(state.get("live_only", {}))
        log.info("region calibration: verified=%s | still-live=%s | persisted=%s",
                 v, live, state.get("persisted", False))
        return state

    b = StateGraph(_CalState)
    b.add_node("derive_and_verify", derive_and_verify)
    b.add_node("persist", persist)
    b.add_node("report", report)
    b.set_entry_point("derive_and_verify")
    b.add_edge("derive_and_verify", "persist")
    b.add_edge("persist", "report")
    b.add_edge("report", END)
    return b.compile()


def main() -> None:
    import argparse
    import logging as _logging
    _logging.basicConfig(level=_logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    here = Path(__file__).resolve().parents[2]   # workers/winin-citrix
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--screens", default=str(here / "docs/sportsbook/atlas-screens"),
                    help="dir of screenshots (atlas shots offline, or a live capture)")
    ap.add_argument("--out", default=str(here / "docs/sportsbook/iwcs-coords.prod.json"))
    args = ap.parse_args()
    final = build_calibration_graph().invoke(
        {"screens_dir": args.screens, "coords_path": args.out})
    print(f"[region_calibration] verified: {sorted(final.get('regions', {}))}")
    print(f"[region_calibration] still need live pass: {sorted(final.get('live_only', {}))}")
    if final.get("error"):
        import sys
        print(final["error"], file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
