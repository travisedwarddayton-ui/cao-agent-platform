"""Locate IWCS form inputs by their LABEL, not by absolute pixel coordinates.

Why this exists
===============
The IWCS Customer-search form is not at a fixed screen position. It shifts
vertically — measured at ~87px on 2026-07-21 — depending on whether a message
banner ("No records found. Try to enter different search criteria.") is
rendered above it. Absolute coordinates calibrated on a clean page therefore
land on the WRONG INPUT once a search has been run: a phone number calibrated
for "Mobile phone:" was typed into "Last name:" instead, and the resulting
empty result set is indistinguishable from a customer who does not exist.

That failure mode is expensive. Combined with a match rule that treated an
inconclusive lookup as "not enrolled", it auto-rejected 19 real customer
deposits in one burst.

The fix is to stop trusting absolute geometry for form fields. Labels move WITH
their inputs, so anchoring on the label is stable under any vertical shift. This
mirrors what `ops/locate_fields.sh` already does for the login page, but for the
left-label/right-input layout of the search form.

Design constraints
==================
- **Vision-free.** Local OCR only (the same engine stack as `ocr_read`); no
  Anthropic key, no network.
- **Fail closed.** A label that is not found, or is found with low confidence,
  returns None. Callers must refuse rather than click a guessed point — an
  off-target click types into nothing and reads back as "not found".
- **Injectable.** The screenshot function and the token source are parameters,
  so the whole module is unit-testable with no display and no OCR engine.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, Optional, Sequence

log = logging.getLogger(__name__)

# How far right of the label's right edge to click, and the acceptable input
# width. The search form's inputs begin a few px after the label's colon; 60px
# lands comfortably inside a ~230px-wide box without reaching its right edge.
CLICK_DX = int(os.environ.get("WININ_FIELD_CLICK_DX", "60"))

# Minimum luminance spread for a crop to count as containing text. A blank IWCS
# value cell is flat background; anything with glyphs spans far more than this.
_INK_THRESHOLD = int(os.environ.get("WININ_REGION_INK_THRESHOLD", "40"))

# A label must be read at least this confidently to be trusted as an anchor.
MIN_LABEL_CONF = float(os.environ.get("WININ_FIELD_MIN_CONF", "0.60"))

# Upscale factors to retry a MISSING label at, in order, before failing closed.
# Full-page OCR at native scale silently drops small labels — the same failure
# read_region_cropped already documents for 'Open'/'yes' in the compliance
# column, and the reason that function crops+upscales instead of reading the
# page. locate_field never got the same treatment, so a label the engine failed
# to SEGMENT was indistinguishable from a label that is genuinely absent.
#
# Measured 2026-08-04 on a live 1920x1080 IWCS frame, same image, same engine,
# varying ONLY the scale:
#     1x   'Mobile phone' MISS      (357 tokens)
#     2x   'Mobile phone' conf 0.95 (344 tokens)
#     3x   'Mobile phone' conf 0.95 (359 tokens)
# In the worker log that miss is 222 of 1,096 locate_form calls (20.3%), each
# one aborting a customer lookup with "anchor 'Mobile phone' not found".
#
# Retry only on a MISS. A label found at 1x is used as-is, so this cannot move
# an existing hit, and it never invents one: every retry runs the same
# confidence gate. Set WININ_FIELD_RETRY_SCALES="" to disable.
_RETRY_SCALES = tuple(
    int(s) for s in os.environ.get("WININ_FIELD_RETRY_SCALES", "2").split(",") if s.strip()
)


@dataclass(frozen=True)
class FieldHit:
    """A located input: where to click, and the evidence for it."""

    label: str
    x: int
    y: int
    conf: float
    label_box: tuple[int, int, int, int]   # x, y, w, h of the matched label


def _tokens_from_screenshot(shot_path: str) -> Sequence:
    """Default token source: OCR the screenshot with the shared engine."""
    from .ocr_read import _select_engine   # lazy: keeps this import-light

    engine = _select_engine(os.environ.get("WININ_OCR_ENGINE", "auto"))
    if not engine.available():
        log.warning("field_locator: no OCR engine available")
        return []
    with open(shot_path, "rb") as fh:      # engines take PNG bytes, not a path
        return engine.tokens(fh.read())


def _tokens_upscaled(shot_path: str, scale: int) -> Sequence:
    """Tokens from the page rendered ``scale``x, in THAT pass's coordinates.

    Deliberately NOT mapped back to native pixels here. ``_find_label`` groups
    tokens into text lines with a fixed 12px bucket (``round(cy / 12)``), and
    dividing each token's box first pushes the two halves of a label across a
    bucket boundary — measured: the mapped-down tokens still contain 'Mobile'
    and 'phone:' yet the phrase no longer matches, while the same tokens
    unmapped match at 0.95. Geometry stays self-consistent within one pass, so
    the caller does the whole location at this scale and converts only the
    final point. Returns [] on any failure, so a missing Pillow or an
    unreadable file degrades to today's fail-closed behaviour.
    """
    import io

    try:
        from PIL import Image

        from .ocr_read import _select_engine

        engine = _select_engine(os.environ.get("WININ_OCR_ENGINE", "auto"))
        if not engine.available():
            return []
        img = Image.open(shot_path)
        big = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
        buf = io.BytesIO()
        big.save(buf, format="PNG")
        return engine.tokens(buf.getvalue())
    except Exception as err:                # pragma: no cover - env dependent
        log.warning("field_locator: %dx retry failed (%s)", scale, err)
        return []


def locate_field(
    label: str,
    shot_path: str,
    *,
    tokens_fn: Optional[Callable[[str], Sequence]] = None,
    click_dx: int = CLICK_DX,
    min_conf: float = MIN_LABEL_CONF,
) -> Optional[FieldHit]:
    """Find the input belonging to ``label`` (e.g. "Mobile phone").

    Returns None — never a guess — when the label cannot be located confidently.
    The click point is offset RIGHT of the label at the label's own vertical
    centre, which is the input's centre in this form's layout.
    """
    from .ocr_read import _find_label   # lazy for the same reason

    tokens = (tokens_fn or _tokens_from_screenshot)(shot_path)
    if not tokens:
        log.warning("field_locator: no OCR tokens for %r", label)
        return None

    scale = 1
    hit = _find_label(tokens, label)
    if hit is None and tokens_fn is None:
        # A miss here is more often a SEGMENTATION failure than an absent label
        # (see _RETRY_SCALES). Re-read the page larger before failing closed.
        # Only for the real token source: an injected tokens_fn is the test's
        # fixture and must be the sole authority on what is on screen.
        for factor in _RETRY_SCALES:
            retry = _tokens_upscaled(shot_path, factor)
            if not retry:
                continue
            found = _find_label(retry, label)
            if found is not None:
                log.info("field_locator: label %r found only at %dx (conf %.2f) "
                         "— native-scale OCR dropped it", label, factor, found.conf)
                hit, tokens, scale = found, retry, factor
                break
    if hit is None:
        log.warning("field_locator: label %r not found on screen", label)
        return None
    if hit.conf < min_conf:
        log.warning("field_locator: label %r conf %.2f < %.2f — failing closed",
                    label, hit.conf, min_conf)
        return None

    # The matched token is the FIRST word of the phrase. Walk right along the
    # same text line to find the phrase's true right edge, so "Mobile phone:"
    # anchors past "phone", not past "Mobile".
    line = [t for t in tokens if abs(t.cy - hit.cy) <= max(6, hit.h)]
    line.sort(key=lambda t: t.x)
    right_edge = hit.x + hit.w
    for t in line:
        if t.x >= hit.x and t.x <= right_edge + 40 and t.text.strip():
            # Stop at the first token that is clearly a value, not part of the
            # label: labels on this form end with a colon.
            right_edge = max(right_edge, t.x + t.w)
            if t.text.rstrip().endswith(":"):
                break

    # Back to root-display pixels. Everything above is in the pass's own
    # coordinates (scale=1 for the normal path, so this is a no-op there);
    # click_dx is a native-space constant and is added AFTER the conversion.
    return FieldHit(
        label=label,
        x=right_edge // scale + click_dx,
        y=hit.cy // scale,
        conf=hit.conf,
        label_box=(hit.x // scale, hit.y // scale,
                   max(1, hit.w // scale), max(1, hit.h // scale)),
    )


# Vertical distance between consecutive rows of the search form, measured from
# OCR token centres (Email 419 → DoB 444 → Home phone 468 → Mobile phone 491).
# The form's ORIGIN moves; its internal row pitch does not.
ROW_PITCH = int(os.environ.get("WININ_FORM_ROW_PITCH", "24"))

# Rows above/below the anchor, as a signed multiple of ROW_PITCH.
_ROW_OFFSETS = {
    "Mobile phone": 0,
    "Home phone":  -1,
    "Date of birth": -2,
    "Email":       -3,
    "Last name":   -4,
    "First name":  -5,
    "Username":    -6,
}

# The Search button sits this far below the anchor row. Measured on both
# layouts (403→519 and 490→609); the small spread is absorbed by the button's
# own height.
SEARCH_BUTTON_DY = int(os.environ.get("WININ_SEARCH_BUTTON_DY", "117"))
SEARCH_BUTTON_DX = int(os.environ.get("WININ_SEARCH_BUTTON_DX", "-30"))


def locate_form(
    shot_path: str,
    *,
    anchor: str = "Mobile phone",
    **kw,
) -> Optional[dict[str, tuple[int, int]]]:
    """Locate the whole search form from ONE reliably-read anchor label.

    Per-label OCR is not uniformly trustworthy on this UI: "Mobile phone" reads
    at 0.96 confidence while "Home phone" degrades to '“ome'/'pn' at 0.31-0.48
    and would be rejected by the confidence gate. Anchoring on the strong label
    and stepping by the form's fixed row pitch gives every row without needing
    every label to survive OCR.

    Returns None (never a guess) when the anchor itself cannot be located.
    """
    hit = locate_field(anchor, shot_path, **kw)
    if hit is None:
        log.warning("locate_form: anchor %r not found — failing closed", anchor)
        return None
    if anchor not in _ROW_OFFSETS:
        log.warning("locate_form: anchor %r has no row offset", anchor)
        return None

    base_row = _ROW_OFFSETS[anchor]
    out: dict[str, tuple[int, int]] = {
        label: (hit.x, hit.y + (off - base_row) * ROW_PITCH)
        for label, off in _ROW_OFFSETS.items()
    }
    out["Search"] = (hit.x + SEARCH_BUTTON_DX, hit.y + SEARCH_BUTTON_DY)
    # 'Clear' sits immediately right of 'Search' (measured 44px, both at the
    # same y). Needed so the search graph can reset stale field values before
    # every lookup — a leftover Home phone/Last name ANDs the query to nothing.
    out["Clear"] = (hit.x + SEARCH_BUTTON_DX + 44, hit.y + SEARCH_BUTTON_DY)
    log.info("locate_form: anchor=%r at (%d,%d) conf=%.2f → %d field(s)",
             anchor, hit.x, hit.y, hit.conf, len(out))
    return out


def locate_fields(
    labels: Sequence[str],
    shot_path: str,
    **kw,
) -> dict[str, Optional[FieldHit]]:
    """Locate several labels from ONE screenshot (one OCR pass, consistent
    geometry). Missing labels map to None so the caller can fail closed on
    exactly the ones it needs."""
    tokens_fn = kw.pop("tokens_fn", None)
    cached: Optional[Sequence] = None

    def _cached(path: str):
        nonlocal cached
        if cached is None:
            cached = (tokens_fn or _tokens_from_screenshot)(path)
        return cached

    return {lb: locate_field(lb, shot_path, tokens_fn=_cached, **kw) for lb in labels}


def read_value_right_of(
    label: str,
    shot_path: str,
    *,
    tokens_fn: Optional[Callable[[str], Sequence]] = None,
    min_conf: float = MIN_LABEL_CONF,
    max_gap: int = 220,
) -> tuple[Optional[str], float, str]:
    """Read the VALUE rendered to the right of ``label`` on the same line.

    IWCS's Customer-details page is a label/value grid ("Full name:  Test
    Customer", "Trading balance:  0.00 USD"). The production clipboard backend
    cannot read it — Citrix does not mirror the session clipboard onto the local
    X selection (proven 2026-07-22: a drag-select highlights the text, Ctrl+C
    leaves the local clipboard untouched). So the value is read from the pixels
    we already have, anchored on its label rather than on a fixed rectangle,
    because the page shifts exactly like the search form does.

    Returns (value, confidence, reason). value is None on any failure — this
    feeds the identity gate, so an unreadable value must never become a guess.
    """
    from .ocr_read import _find_label

    tokens = (tokens_fn or _tokens_from_screenshot)(shot_path)
    if not tokens:
        return None, 0.0, "no OCR tokens"

    hit = _find_label(tokens, label)
    if hit is None:
        return None, 0.0, f"label {label!r} not found"

    # Same text line as the label, to its right, within max_gap so we stop at
    # the next column of the grid rather than swallowing it.
    line = [t for t in tokens
            if abs(t.cy - hit.cy) <= max(6, hit.h) and t.x > hit.x]
    line.sort(key=lambda t: t.x)

    # Skip the remaining words of the label itself (they end with the colon).
    idx = 0
    for i, t in enumerate(line):
        if t.text.rstrip().endswith(":"):
            idx = i + 1
            break

    value_toks = []
    prev_right = None
    for t in line[idx:]:
        if prev_right is not None and t.x - prev_right > max_gap:
            break
        if not t.text.strip():
            continue
        value_toks.append(t)
        prev_right = t.x + t.w

    if not value_toks:
        return None, 0.0, f"no value tokens right of {label!r}"

    conf = min(t.conf for t in value_toks)
    if conf < min_conf:
        return None, conf, f"value conf {conf:.2f} < {min_conf:.2f}"

    return " ".join(t.text for t in value_toks).strip(), conf, ""


def read_region_text(
    rect: tuple[int, int, int, int],
    shot_path: str,
    *,
    tokens_fn: Optional[Callable[[str], Sequence]] = None,
    min_conf: float = MIN_LABEL_CONF,
) -> tuple[Optional[str], float, str]:
    """Read the text whose tokens fall inside ``rect`` = (x1, y1, x2, y2).

    Label-anchoring does NOT work on the Customer-details grid: IWCS renders the
    labels in a lighter weight than the values and the OCR engine drops them
    entirely — a token dump of the name row yields 'Test', 'Customer' and no
    'Full name:' at all. The values themselves read at 0.96. So values are
    addressed by their measured rectangle, the same rectangles the clipboard
    backend used, just read from pixels instead of a clipboard Citrix refuses
    to mirror.

    Returns (text, confidence, reason); text is None on failure — never a guess.
    """
    x1, y1, x2, y2 = rect
    tokens = (tokens_fn or _tokens_from_screenshot)(shot_path)
    if not tokens:
        return None, 0.0, "no OCR tokens"

    inside = [t for t in tokens if x1 <= t.cx <= x2 and y1 <= t.cy <= y2]
    if not inside:
        return None, 0.0, f"no tokens inside {rect}"

    inside.sort(key=lambda t: (t.cy, t.x))
    conf = min(t.conf for t in inside)
    if conf < min_conf:
        return None, conf, f"region conf {conf:.2f} < {min_conf:.2f}"
    return " ".join(t.text for t in inside).strip(), conf, ""


def read_region_cropped(
    rect: tuple[int, int, int, int],
    shot_path: str,
    *,
    scale: int = 4,
    min_conf: float = MIN_LABEL_CONF,
) -> tuple[Optional[str], float, str]:
    """Read ``rect`` by CROPPING and UPSCALING it before OCR.

    Full-page OCR silently drops short bold words: a token dump of the live
    compliance column returned 'Last login: 07/21/2026' but no 'Open' and no
    'yes', because at page scale those words are too small for the engine to
    segment. Cropping to the value and enlarging it makes them read at high
    confidence, which is the same reason ops/locate_fields.sh resizes 200%
    before OCRing the login page.

    Returns (text, confidence, reason); None on failure — never a guess. An
    EMPTY region (IWCS renders blank for "no suspension") returns ("", 1.0, "")
    so callers can distinguish "read it, it's empty" from "couldn't read it".
    """
    try:
        from PIL import Image
        import pytesseract
    except Exception as err:  # pragma: no cover - env dependent
        return None, 0.0, f"OCR deps unavailable: {err}"

    x1, y1, x2, y2 = rect
    try:
        img = Image.open(shot_path).crop((x1, y1, x2, y2))
        # Decide "blank" from the PIXELS, not from a failed OCR. Tesseract
        # returns low-confidence noise for an empty cell, and inferring
        # emptiness from that noise would make an UNREADABLE compliance field
        # look like a clear one — the permissive answer, on a money gate.
        grey = img.convert("L")
        lo, hi = grey.getextrema()
        if hi - lo < _INK_THRESHOLD:
            return "", 1.0, ""
        img = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
        # psm 7 = one text line, which is what a value cell is.
        data = pytesseract.image_to_data(
            img, config="--psm 7", output_type=pytesseract.Output.DICT)
    except Exception as err:
        return None, 0.0, f"crop OCR failed: {err}"

    words, confs = [], []
    for text, c in zip(data.get("text", []), data.get("conf", [])):
        t = (text or "").strip()
        if not t:
            continue
        try:
            cf = float(c) / 100.0
        except (TypeError, ValueError):
            continue
        if cf < 0:
            continue
        words.append(t)
        confs.append(cf)

    if not words:
        return "", 1.0, ""          # no glyphs segmented, and the crop had ink
    conf = min(confs)
    if conf < min_conf:
        return None, conf, f"region conf {conf:.2f} < {min_conf:.2f}"
    return " ".join(words), conf, ""
