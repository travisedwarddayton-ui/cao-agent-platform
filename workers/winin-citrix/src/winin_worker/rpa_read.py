"""Deterministic RPA read-backend for the IWCS deposit subgraph (PRODUCTION).

This is the production read path. It reads values off the IWCS canvas WITHOUT
pixel-reading (no OCR, no vision API) by driving the same mechanism a human
uses: select the on-screen text and copy it. IWCS renders as selectable HTML
inside the Citrix HDX session, and Citrix's clipboard redirection mirrors the
remote clipboard onto the local X CLIPBOARD selection — so after a Ctrl+C we
read the exact characters IWCS drew with ``xclip``. Deterministic, replayable,
and the value is IWCS's own text, not our interpretation of pixels.

Relationship to the other read backends
========================================
- ``rpa_clipboard`` (this module) — **production**. Deterministic select+copy.
- ``ocr`` (ocr_read.py) — **TEST/verification only**. OCR is a pixel read; it
  belongs in the harness that validates a calibration, never on the prod path.
- ``vision`` (vision_agent.py) — legacy Claude vision loop; retained only as an
  explicit, opt-in fallback.

Mechanism (per read)
====================
1. Clear the local clipboard to a sentinel (so a stale value from a previous
   read can never be mistaken for this one — the #1 clipboard-RPA footgun).
2. Select the target text:
     • text region → drag-select the calibrated rectangle
       (mousedown at one corner, drag to the opposite corner, mouseup);
     • input field → click into it, Ctrl+A.
3. Ctrl+C, settle (~150 ms) for the HDX clipboard round-trip.
4. Read the local CLIPBOARD selection with ``xclip -o``.
5. If the clipboard still holds the sentinel, nothing was copied → FAIL CLOSED
   (return ok=False; the strict backend aborts, ocr+/vision may fall back). We
   never fabricate a value.

Calibration
===========
Where each value renders is calibrated once (rpa_calibrate, or by hand) into the
same ``iwcs-coords.json`` the click coordinates live in, under ``*_region`` keys
holding ``[x1, y1, x2, y2]`` selection rectangles. A read whose required region
is not calibrated returns ok=False with a clear reason rather than guessing —
same fail-closed contract as the OCR backend.

The value parsers are text-based and pure (take a string, return a value), so
they unit-test without xdotool, xclip, or a live IWCS. See tests/test_rpa_read.py.
"""

from __future__ import annotations

import difflib
import json
import logging
import os
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

# Reuse the canonical IWCS strings + text utilities from the OCR module. These
# are DATA describing the IWCS deployment (labels/formats), shared by both
# backends — not control-flow. Keeping one copy avoids drift between prod (RPA)
# and the test (OCR) reader.
from .ocr_read import (
    ADJUST_SUBMIT_LABEL,
    PAGE_TITLES,
    SEARCH_SUBMIT_LABEL,
    TRANSACTION_CLASS,
    TRANSACTION_TYPE,
    VOUCHER_HEADER,
    VOUCHER_SUBMIT_LABEL,
    VOUCHER_TYPE,
    _FUZZY,
    _ledger_ref_from_text,
    _norm,
    count_result_rows,
    extract_voucher_ref_text,
    parse_money,
    parse_transaction_rows,
)

log = logging.getLogger(__name__)

# Location of the persisted coords/regions JSON. Kept in sync with
# iwcs_calibrate.COORDS_PATH but defined here so this module stays free of the
# vision-agent import chain (anthropic) — it's the deterministic prod path.
COORDS_PATH = Path(os.environ.get(
    "WININ_IWCS_COORDS_PATH",
    "/etc/winin-worker/iwcs-coords.json",
))

# Sentinel written to the clipboard before every copy. If it survives the copy,
# nothing was selected / the HDX clipboard didn't sync → the read failed.
_CLIP_SENTINEL = "\x00WININ_CLIP_EMPTY\x00"

# Settle time (seconds) between Ctrl+C and reading the clipboard — the remote
# Citrix clipboard has to propagate to the local X server. Overridable for
# slower links.
_CLIP_SETTLE = float(os.environ.get("WININ_RPA_CLIP_SETTLE", "0.15"))


# ─── Region calibration ──────────────────────────────────────────────────────
#
# Selection rectangles for the read boundaries, plus the input-field click
# points reused from the click-coords. All calibrated into iwcs-coords.json.
#
# Required per read:
#   balance       → balance_region
#   form          → page_title_region (+ optional submit/dropdown regions)
#   confirmation  → confirmation_region OR balance_after_region (one suffices)
#
# Optional regions degrade gracefully to None rather than aborting the read.

REGION_KEYS = [
    "balance_region",            # trading-balance value on the customer banner
    "customer_name_region",      # customer full name on the banner
    "page_title_region",         # orange page heading (Adjust Balance / …)
    "submit_button_region",      # primary submit button label
    "tx_class_value_region",     # Transaction class current value
    "tx_type_value_region",      # Transaction type current value
    "balance_after_region",      # post-submit trading balance
    "confirmation_region",       # success banner text
    "ledger_ref_region",         # journal / transaction reference
    "error_region",              # red error-banner text
    # ── Voucher leg (D-007) — the Manage-vouchers Add-new form + its result ──
    "voucher_header_region",           # 'Manage vouchers' heading
    "voucher_customer_name_region",    # customer full name in context (banner)
    "voucher_type_value_region",       # selected 'Voucher type' dropdown value
    "voucher_description_value_region",# 'Description' field value
    "voucher_save_button_region",      # the 'Save' button label
    "voucher_confirmation_region",     # post-Save success banner
    "voucher_ref_region",              # issued voucher ref (V-NNNNN)
    "voucher_error_region",            # voucher error banner
    "balance_history_list_region",     # Balance-history table (Tier-3 reconcile source)
    "search_results_region",           # customer-search results list (result-set gate)
]


def load_regions(path: Path = COORDS_PATH) -> dict[str, Any]:
    """Load calibrated selection rectangles + field points from the coords JSON.

    Returns a dict mapping region key → (x1,y1,x2,y2) for ``*_region`` keys and
    key → (x,y) for point keys (e.g. ``amount_input``). Empty dict when the file
    doesn't exist — reads then fail closed until calibration is run."""
    if not path.exists():
        return {}
    raw = json.loads(path.read_text())
    out: dict[str, Any] = {}
    for k, v in raw.items():
        try:
            if k.endswith("_region") and len(v) == 4:
                out[k] = (int(v[0]), int(v[1]), int(v[2]), int(v[3]))
            elif len(v) == 2:
                out[k] = (int(v[0]), int(v[1]))
        except (TypeError, ValueError):
            continue
    return out


# ─── Text-based value parsers (pure) ─────────────────────────────────────────


def parse_balance_text(text: Optional[str]) -> Optional[float]:
    """Balance value from the clipboard text of the balance region. The region
    is calibrated tightly around the value, so a direct money-parse is right —
    no geometry needed (unlike the OCR path which anchors on the label)."""
    if not text:
        return None
    return parse_money(text)


def classify_title_text(text: Optional[str]) -> Optional[str]:
    """Map the page-title region's clipboard text to a known IWCS page title.
    Substring match first, then fuzzy (tolerates a stray selected char), else
    None — never guesses a title that isn't a good match."""
    n = _norm(text).lower()
    if not n:
        return None
    for title in PAGE_TITLES:
        if title.lower() in n:
            return title
    best, best_ratio = None, 0.0
    for title in PAGE_TITLES:
        r = difflib.SequenceMatcher(None, title.lower(), n).ratio()
        if r > best_ratio:
            best, best_ratio = title, r
    return best if best_ratio >= _FUZZY else None


def classify_submit_text(text: Optional[str]) -> Optional[str]:
    n = _norm(text).lower()
    if not n:
        return None
    if ADJUST_SUBMIT_LABEL.lower() in n:
        return ADJUST_SUBMIT_LABEL
    if SEARCH_SUBMIT_LABEL.lower() in n:
        return SEARCH_SUBMIT_LABEL
    # fuzzy last resort
    if difflib.SequenceMatcher(None, ADJUST_SUBMIT_LABEL.lower(), n).ratio() >= _FUZZY:
        return ADJUST_SUBMIT_LABEL
    if difflib.SequenceMatcher(None, SEARCH_SUBMIT_LABEL.lower(), n).ratio() >= _FUZZY:
        return SEARCH_SUBMIT_LABEL
    return None


def match_canonical(text: Optional[str], canonical: str) -> Optional[str]:
    """Return ``canonical`` when the clipboard text matches it (substring or
    fuzzy), else None. Used for the dropdown-value verification, which stays
    conservative: a non-match yields None → ensure_dropdowns refuses. We never
    coerce a mismatched value into the canonical one."""
    n = _norm(text).lower()
    if not n:
        return None
    if canonical.lower() in n:
        return canonical
    if difflib.SequenceMatcher(None, canonical.lower(), n).ratio() >= _FUZZY:
        return canonical
    return None


def extract_ledger_ref_text(text: Optional[str]) -> Optional[str]:
    """Journal/transaction reference from a clipboard read. Same label-anchored
    parser the OCR backend uses (JO-NNNNN → 'Journal posted. ID=N' → labelled
    ID=N → bare numeric id) so prod and test never drift."""
    return _ledger_ref_from_text(text)


def extract_error_text(text: Optional[str]) -> Optional[str]:
    """Return the error-banner text if the region copied a non-empty,
    error-shaped string. The error region is only selected when an error banner
    is present; any non-trivial text there is treated as the error."""
    n = _norm(text)
    return n or None


# ─── Selection + clipboard primitives ────────────────────────────────────────


def _xdo(display: str, args: list[str], *, timeout: int = 30) -> None:
    env = os.environ.copy()
    env["DISPLAY"] = display
    r = subprocess.run(["xdotool", *args], env=env, capture_output=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(
            f"xdotool {args[0]} failed (rc={r.returncode}): "
            f"{r.stderr[:300].decode('utf-8', errors='replace')}"
        )


def _clipboard_set(display: str, value: str) -> None:
    env = os.environ.copy()
    env["DISPLAY"] = display
    # NOT capture_output: `xclip -i` forks a daemon that keeps serving the
    # selection after the parent exits, and that child INHERITS the stdout/
    # stderr pipes. subprocess.run then blocks waiting for an EOF that only
    # arrives when the daemon dies — i.e. it always hits the timeout. Sending
    # both streams to /dev/null leaves the daemon holding nothing to wait on.
    subprocess.run(
        ["xclip", "-selection", "clipboard", "-i"],
        input=value.encode(), env=env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=10, check=True,
    )


def _clipboard_get(display: str) -> str:
    env = os.environ.copy()
    env["DISPLAY"] = display
    r = subprocess.run(
        ["xclip", "-selection", "clipboard", "-o"],
        env=env, capture_output=True, timeout=10,
    )
    # xclip exits non-zero when the selection is empty; treat as empty string.
    return r.stdout.decode("utf-8", errors="replace") if r.returncode == 0 else ""


def _drag_select(display: str, rect: tuple[int, int, int, int]) -> None:
    x1, y1, x2, y2 = rect
    _xdo(display, ["mousemove", "--sync", str(x1), str(y1)])
    _xdo(display, ["mousedown", "1"])
    time.sleep(0.03)
    _xdo(display, ["mousemove", "--sync", str(x2), str(y2)])
    time.sleep(0.03)
    _xdo(display, ["mouseup", "1"])


def _select_field(display: str, point: tuple[int, int]) -> None:
    x, y = point
    _xdo(display, ["mousemove", "--sync", str(x), str(y)])
    _xdo(display, ["click", "1"])
    time.sleep(0.03)
    _xdo(display, ["key", "ctrl+a"])


def _copy_region(display: str, rect: tuple[int, int, int, int]) -> Optional[str]:
    """Drag-select ``rect``, Ctrl+C, return the clipboard text. Returns None if
    the sentinel survived (nothing selected / no HDX clipboard sync)."""
    _clipboard_set(display, _CLIP_SENTINEL)
    _drag_select(display, rect)
    _xdo(display, ["key", "ctrl+c"])
    time.sleep(_CLIP_SETTLE)
    val = _clipboard_get(display)
    if val == _CLIP_SENTINEL or val == "":
        return None
    return val


def _copy_field(display: str, point: tuple[int, int]) -> Optional[str]:
    """Click into a field, select-all, Ctrl+C. Returns "" for an empty field
    (a legitimate read — distinct from None which means the copy didn't fire)."""
    _clipboard_set(display, _CLIP_SENTINEL)
    _select_field(display, point)
    _xdo(display, ["key", "ctrl+c"])
    time.sleep(_CLIP_SETTLE)
    val = _clipboard_get(display)
    if val == _CLIP_SENTINEL:
        # Ctrl+A on an empty field copies nothing → sentinel survives → the
        # field is empty. This is a valid read, not a failure.
        return ""
    return val


# ─── Public reader (mirrors OCRReader's surface) ─────────────────────────────


@dataclass(frozen=True)
class RPARead:
    """Result of one deterministic clipboard read. ``ok`` gates trust — same
    contract as OCRRead so deposit_subgraph treats the two identically."""

    fields: dict[str, Any]
    ok: bool
    engine: str = "rpa_clipboard"
    reason: str = ""


# A region-copy function: (display, rect) -> Optional[str]. Injectable so tests
# drive the reader without xdotool/xclip or a live session.
CopyFn = Callable[[str, tuple], Optional[str]]


class RPAClipboardReader:
    """Deterministic screen reader backed by Citrix clipboard redirection.

    One instance per process. ``copy_region_fn`` / ``copy_field_fn`` default to
    the real xdotool+xclip primitives; tests inject fakes."""

    def __init__(
        self,
        regions: Optional[dict[str, Any]] = None,
        display: str = ":99",
        copy_region_fn: Optional[CopyFn] = None,
        copy_field_fn: Optional[CopyFn] = None,
    ) -> None:
        self.regions = regions if regions is not None else load_regions()
        self.display = display
        self._copy_region = copy_region_fn or _copy_region
        self._copy_field = copy_field_fn or _copy_field

    def available(self) -> bool:
        """True when the clipboard tooling exists AND at least the minimum
        regions are calibrated. Mirrors OCRReader.available() so the dispatch in
        deposit_subgraph can fall back / fail closed uniformly."""
        if not _have("xclip") or not _have("xdotool"):
            return False
        return bool(self.regions)

    # ── region read helpers ──
    def _region(self, key: str) -> Optional[tuple]:
        return self.regions.get(key)

    def _read_region(self, key: str) -> Optional[str]:
        rect = self._region(key)
        if rect is None or len(rect) != 4:
            return None
        return self._copy_region(self.display, rect)

    # ── the three read boundaries (match OCRReader) ──

    def read_balance(self, page: Any) -> RPARead:
        if self._region("balance_region") is None:
            return RPARead({"balance": None, "customer_name": None}, False,
                           reason="balance_region not calibrated")
        raw = self._read_region("balance_region")
        bal = parse_balance_text(raw)
        name = _norm(self._read_region("customer_name_region")) or None \
            if self._region("customer_name_region") else None
        fields = {"balance": bal, "customer_name": name}
        if bal is None:
            return RPARead(fields, False,
                           reason=f"balance region copied {raw!r}; no money value")
        return RPARead(fields, True)

    def read_transaction_rows(self, page: Any) -> Optional[list]:
        """Recent rows of the customer's Balance history / Transactions list, for the
        G10 Tier-3 reconcile subgraph (recover a ledger ref when the transient banner
        was unreadable). The parser (``parse_transaction_rows``) is ARMED and tested; it
        is header-driven and fails closed on ambiguity. Still LIVE-GATED on GEOMETRY: the
        ``balance_history_list_region`` rect is not in the atlas census (the operator
        drag-selects the table during the supervised pass). Uncalibrated region → None so
        reconcile fails closed; calibrated but no trustworthy rows parsed → None too."""
        if self._region("balance_history_list_region") is None:
            return None
        rows = parse_transaction_rows(self._read_region("balance_history_list_region"))
        return rows or None

    def read_result_count(self, page: Any) -> Optional[int]:
        """Number of rows in a Customer-search RESULTS list, for the search result-set
        gate (0 → no customer, 1 → open, >1 → ambiguous — all handled by the gate). The
        counter (``count_result_rows``) is ARMED and tested. Still LIVE-GATED on GEOMETRY:
        ``search_results_region`` is not in the census (operator drag-selects the results
        list live). Uncalibrated region OR an unreadable copy → None → the gate fails
        closed rather than opening row 1. Defense-in-depth: the authoritative identity
        check is verify_match's name-match downstream."""
        if self._region("search_results_region") is None:
            return None
        text = self._read_region("search_results_region")
        return count_result_rows(text) if text is not None else None

    def read_form_state(self, page: Any) -> RPARead:
        if self._region("page_title_region") is None:
            return RPARead(_empty_form(), False, reason="page_title_region not calibrated")
        title = classify_title_text(self._read_region("page_title_region"))
        submit = classify_submit_text(self._read_region("submit_button_region")) \
            if self._region("submit_button_region") else None
        tx_class = match_canonical(self._read_region("tx_class_value_region"), TRANSACTION_CLASS) \
            if self._region("tx_class_value_region") else None
        tx_type = match_canonical(self._read_region("tx_type_value_region"), TRANSACTION_TYPE) \
            if self._region("tx_type_value_region") else None
        amount_empty = None
        pt = self.regions.get("amount_input")
        if pt is not None and len(pt) == 2:
            amount_empty = (self._copy_field(self.display, pt) or "").strip() == ""
        # Adjust Balance is the only page whose title is 'Adjust Balance' AND
        # (when calibrated) whose submit button reads 'Adjust account'. The
        # title alone is the minimum discriminator; submit reinforces it.
        form_visible = title == "Adjust Balance" and submit in (None, ADJUST_SUBMIT_LABEL)
        fields = {
            "form_visible": form_visible,
            "page_title": title,
            "submit_button_label": submit,
            "transaction_class_value": tx_class,
            "transaction_type_value": tx_type,
            "amount_field_empty": bool(amount_empty) if amount_empty is not None else True,
        }
        ok = title is not None
        return RPARead(fields, ok, reason="" if ok else "no known IWCS page title recognised")

    def read_confirmation(self, page: Any) -> RPARead:
        err = None
        if self._region("error_region") is not None:
            err = extract_error_text(self._read_region("error_region"))
        ba = None
        for key in ("balance_after_region", "balance_region"):
            if self._region(key) is not None:
                ba = parse_balance_text(self._read_region(key))
                if ba is not None:
                    break
        conf_text = _norm(self._read_region("confirmation_region")) or None \
            if self._region("confirmation_region") else None
        ledger = extract_ledger_ref_text(self._read_region("ledger_ref_region")) \
            if self._region("ledger_ref_region") else None
        fields = {
            "balance_after": ba,
            "confirmation_text": conf_text,
            "ledger_ref": ledger,
            "error_text": err,
        }
        if err:
            # A read error banner is itself a trustworthy read — no money moved.
            return RPARead(fields, True, reason="error banner")
        if self._region("balance_after_region") is None and self._region("balance_region") is None:
            return RPARead(fields, False, reason="no balance_after/balance region calibrated")
        if ba is None:
            return RPARead(fields, False, reason="balance_after region copied no money value")
        return RPARead(fields, True)

    # ── Voucher leg (D-007) — its own form + confirmation shapes (NOT the
    #    deposit ones; voucher_subgraph expects header/customer/type/desc/save). ──

    def read_voucher_form(self, page: Any) -> RPARead:
        """Read the Manage-vouchers 'Add new' form the voucher leg gates on.
        Fails closed until the voucher regions are calibrated. Values are copied
        verbatim (clipboard); the voucher_type check downstream is an EXACT match
        so we do not fuzzily coerce here."""
        if self._region("voucher_header_region") is None:
            return RPARead(_empty_voucher_form(), False,
                           reason="voucher_header_region not calibrated")
        header = _norm(self._read_region("voucher_header_region")) or None
        name = (_norm(self._read_region("voucher_customer_name_region")) or None) \
            if self._region("voucher_customer_name_region") else None
        vtype = (_norm(self._read_region("voucher_type_value_region")) or None) \
            if self._region("voucher_type_value_region") else None
        desc = (_norm(self._read_region("voucher_description_value_region")) or None) \
            if self._region("voucher_description_value_region") else None
        save_txt = self._read_region("voucher_save_button_region") \
            if self._region("voucher_save_button_region") else None
        save_present = bool(save_txt and VOUCHER_SUBMIT_LABEL.lower() in save_txt.lower())
        fields = {
            "header": header,
            "customer_name": name,
            "voucher_type_value": vtype,
            "description_value": desc,
            "save_button_present": save_present,
        }
        ok = header is not None
        return RPARead(fields, ok, reason="" if ok else "voucher form header not read")

    def read_voucher_confirmation(self, page: Any) -> RPARead:
        """Read the post-Save voucher result: confirmation banner, issued ref
        (V-NNNNN), or error. An error banner is itself a trustworthy read."""
        err = extract_error_text(self._read_region("voucher_error_region")) \
            if self._region("voucher_error_region") else None
        conf = (_norm(self._read_region("voucher_confirmation_region")) or None) \
            if self._region("voucher_confirmation_region") else None
        ref = extract_voucher_ref_text(self._read_region("voucher_ref_region")) \
            if self._region("voucher_ref_region") else None
        fields = {"confirmation_text": conf, "voucher_ref": ref, "error_text": err}
        if err:
            return RPARead(fields, True, reason="error banner")
        if self._region("voucher_confirmation_region") is None and \
           self._region("voucher_ref_region") is None:
            return RPARead(fields, False, reason="no voucher confirmation region calibrated")
        if conf is None and ref is None:
            return RPARead(fields, False, reason="voucher confirmation read nothing")
        return RPARead(fields, True)


def _empty_voucher_form() -> dict[str, Any]:
    return {
        "header": None,
        "customer_name": None,
        "voucher_type_value": None,
        "description_value": None,
        "save_button_present": False,
    }


def _empty_form() -> dict[str, Any]:
    return {
        "form_visible": False,
        "page_title": None,
        "submit_button_label": None,
        "transaction_class_value": None,
        "transaction_type_value": None,
        "amount_field_empty": True,
    }


def _have(cmd: str) -> bool:
    from shutil import which
    return which(cmd) is not None


_READER: Optional[RPAClipboardReader] = None


def get_reader() -> RPAClipboardReader:
    """Process-wide singleton reader."""
    global _READER
    if _READER is None:
        _READER = RPAClipboardReader()
    return _READER
