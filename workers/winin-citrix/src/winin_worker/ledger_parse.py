"""Parse the IWCS Balance-history table from a screenshot, by COLUMN band.

Splitting an OCR line on whitespace is fragile here: some rows have an empty
Description (Returns show no 'Slip'), so column counts vary and a positional
split misaligns every field after the gap. Instead we OCR with token positions
(pytesseract image_to_data), learn each column's x-band from the header row,
and assign every token to (column, row) by its x and y. Empty cells stay empty
instead of shifting their neighbours.

Money integrity: the table's running-balance column lets each row be checked
against the previous one (current = prev_current + credit - debit). That check
lives in verify_running_balance so the store only trusts arithmetic-clean rows.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

# Header labels in table order, with the canonical field name we map them to.
# Matching is fuzzy (substring, case-insensitive) so minor OCR noise in the
# header still anchors the column.
_HEADER_COLUMNS = [
    ("transaction id", "transaction_id"),
    ("value date",     "value_date"),
    ("tx type",        "tx_type"),
    ("reference",      "reference"),
    ("ext",            "ext_reference"),      # 'Ext. reference'
    ("description",    "description"),
    ("created by",     "created_by_user"),
    ("ccy",            "ccy"),
    ("debit",          "debit_amount"),
    ("credit",         "credit_amount"),
    ("current balance", "current_balance"),
    ("withdrawal balance", "withdrawal_balance"),
    ("trading balance", "trading_balance"),
]


@dataclass
class RawLedgerRow:
    transaction_id:  Optional[str]
    value_date:      Optional[str]
    tx_type:         Optional[str]
    reference:       Optional[str]
    ext_reference:   Optional[str]
    description:     Optional[str]
    created_by_user: Optional[str]
    ccy:             Optional[str]
    debit_amount:    Optional[str]
    credit_amount:   Optional[str]
    current_balance: Optional[str]
    withdrawal_balance: Optional[str]
    trading_balance: Optional[str]


def _money_to_cents(s: Optional[str]) -> Optional[int]:
    if not s:
        return None
    m = re.search(r"-?\d[\d,]*\.\d{2}", s.replace(" ", ""))
    if not m:
        # allow bare integer dollars
        m2 = re.search(r"-?\d[\d,]*", s.replace(" ", ""))
        if not m2:
            return None
        val = m2.group(0).replace(",", "")
        try:
            return int(round(float(val) * 100))
        except ValueError:
            return None
    val = m.group(0).replace(",", "")
    try:
        return int(round(float(val) * 100))
    except ValueError:
        return None


def _tokens(image) -> list[dict]:
    import pytesseract
    data = pytesseract.image_to_data(image, config="--psm 6",
                                     output_type=pytesseract.Output.DICT)
    out = []
    for i, txt in enumerate(data["text"]):
        t = (txt or "").strip()
        if not t:
            continue
        try:
            conf = float(data["conf"][i]) / 100.0
        except (TypeError, ValueError):
            conf = 0.0
        if conf < 0:
            continue
        out.append({
            "text": t, "conf": conf,
            "x": int(data["left"][i]), "y": int(data["top"][i]),
            "w": int(data["width"][i]), "h": int(data["height"][i]),
        })
    return out


def _column_bands(header_tokens: list[dict]) -> Optional[list[tuple[str, int, int]]]:
    """From the header row tokens, produce (field, x_lo, x_hi) bands. Boundaries
    sit at the midpoints between adjacent column start-x's."""
    # Group header tokens into columns by joining tokens on the same line.
    header_tokens = sorted(header_tokens, key=lambda t: t["x"])
    # Find each canonical column's leftmost x by matching its header label.
    text_by_x = [(t["x"], t["text"].lower()) for t in header_tokens]
    joined = " ".join(t for _, t in text_by_x)
    if "transaction" not in joined:
        return None
    starts: list[tuple[str, int]] = []
    used = [False] * len(header_tokens)
    for label, field in _HEADER_COLUMNS:
        words = label.split()
        # find a run of header tokens matching this label's first word
        for i, t in enumerate(header_tokens):
            if used[i]:
                continue
            if t["text"].lower().startswith(words[0][:4]):
                starts.append((field, t["x"]))
                used[i] = True
                break
    if len(starts) < 6:
        return None
    starts.sort(key=lambda s: s[1])
    bands = []
    for i, (field, x) in enumerate(starts):
        lo = 0 if i == 0 else (starts[i - 1][1] + x) // 2
        hi = 10_000 if i == len(starts) - 1 else (x + starts[i + 1][1]) // 2
        bands.append((field, lo, hi))
    return bands


# Fixed crop boxes on the NORMALIZED (1920x1080) Balance-history results page.
# The table renders at the same position on every page, so header/body y-bands
# are stable; content changes, layout doesn't. OCR'ing the thin header row
# together with the data drops it (psm6 loses the top line), so they are read in
# two passes and combined — both crops share the same x origin, so x aligns.
HEADER_BOX = (10, 476, 1918, 497)
BODY_BOX = (10, 499, 1918, 662)
_SCALE = 2

# Column x-bands calibrated from the DATA row positions on the normalized page
# (numeric columns right-align while headers left-align, so header-derived bands
# misplace Transaction ID / amounts). (field, x_lo, x_hi) in original-image px.
# RECALIBRATED 2026-07-23 from live-measured token positions (juan_final.png,
# 1920x1080, same geometry as page.screenshot()). The prior bands were shifted
# ~150-290px left of the real columns (created_by_user data at 1070-1132 sat in
# the 780-960 band; credits at ~1458 fell into the current_balance band 1420-1600
# -> every deposit's credit landed in current_balance, credit_cents=0, so the
# running-balance check quarantined every row). Boundaries sit in the gaps
# between adjacent columns; numeric columns right-align, so the left edge is set
# generously to admit wider amounts without underflowing into the prior column.
BODY_COLUMN_BANDS = [
    ("transaction_id",      60,  150),
    ("value_date",         150,  228),
    ("tx_type",            228,  335),
    ("reference",          335,  425),
    ("ext_reference",      425,  560),
    ("description",        560, 1050),
    ("created_by_user",   1050, 1180),
    ("ccy",               1180, 1262),
    ("debit_amount",      1262, 1382),
    ("credit_amount",     1382, 1512),
    ("current_balance",   1512, 1652),
    ("withdrawal_balance",1652, 1802),
    ("trading_balance",   1802, 1918),
]


def _ocr_box(image, box):
    from PIL import Image as _Im
    crop = image.crop(box)
    crop = crop.resize((crop.width * _SCALE, crop.height * _SCALE), _Im.LANCZOS)
    toks = _tokens(crop)
    # map token x back to the ORIGINAL image x so header and body align
    for t in toks:
        t["x"] = box[0] + t["x"] // _SCALE
        t["w"] = t["w"] // _SCALE
        t["y"] = t["y"] // _SCALE
    return toks


def parse_ledger_table(image, *, row_tolerance: int = 6,
                       header_box=HEADER_BOX, body_box=BODY_BOX) -> list[RawLedgerRow]:
    """Parse a Balance-history results screenshot (full normalized page) into
    structured rows. Two-pass: header strip → column bands; body strip → rows,
    binned into columns by x. Empty cells stay empty."""
    # Confirm we're on the ledger table (header present), then bin the DATA by
    # the calibrated data-column bands (robust to header/data alignment offset).
    header_line = _ocr_box(image, header_box)
    joined = " ".join(t["text"].lower() for t in header_line)
    if "transaction" not in joined:
        return []
    bands = BODY_COLUMN_BANDS

    body = _ocr_box(image, body_box)
    if not body:
        return []
    body.sort(key=lambda t: (t["y"], t["x"]))
    rows: list[list[dict]] = []
    for t in body:
        if rows and abs(t["y"] - rows[-1][0]["y"]) <= row_tolerance:
            rows[-1].append(t)
        else:
            rows.append([t])

    out = []
    for row in rows:
        cells = {field: [] for field, _, _ in bands}
        for t in row:
            cx = t["x"] + t["w"] // 2
            for field, lo, hi in bands:
                if lo <= cx < hi:
                    cells[field].append(t["text"])
                    break
        vals = {f: (" ".join(v).strip() or None) for f, v in cells.items()}
        # A real row starts with a numeric Transaction ID.
        tid = vals.get("transaction_id")
        if not tid or not re.match(r"^\d{4,}$", tid.replace(" ", "")):
            continue
        out.append(RawLedgerRow(
            transaction_id=tid.replace(" ", ""),
            value_date=vals.get("value_date"),
            tx_type=vals.get("tx_type"),
            reference=vals.get("reference"),
            ext_reference=vals.get("ext_reference"),
            description=vals.get("description"),
            created_by_user=vals.get("created_by_user"),
            ccy=vals.get("ccy"),
            debit_amount=vals.get("debit_amount"),
            credit_amount=vals.get("credit_amount"),
            current_balance=vals.get("current_balance"),
            withdrawal_balance=vals.get("withdrawal_balance"),
            trading_balance=vals.get("trading_balance"),
        ))
    return out


def verify_running_balance(rows_oldest_first: list[RawLedgerRow]) -> list[str]:
    """Return a per-row reconciliation verdict, checking the running balance:
    current_balance[i] == current_balance[i-1] + credit[i] - debit[i].

    The IWCS table is shown newest-first; pass it OLDEST-first so the arithmetic
    runs forward. First row has no predecessor → 'unverifiable' (still stored,
    just not asserted). A mismatch → 'quarantined_math' (an OCR digit error or a
    row we misread) and is never trusted as truth.
    """
    from .iwcs_ledger_store import RECON_CLEAN, RECON_QUARANTINE_MATH, RECON_UNVERIFIABLE

    verdicts = []
    prev_bal: Optional[int] = None
    for r in rows_oldest_first:
        cur = _money_to_cents(r.current_balance)
        deb = _money_to_cents(r.debit_amount) or 0
        cred = _money_to_cents(r.credit_amount) or 0
        if cur is None:
            verdicts.append(RECON_QUARANTINE_MATH)
            prev_bal = None
            continue
        if prev_bal is None:
            verdicts.append(RECON_UNVERIFIABLE)
        else:
            expected = prev_bal + cred - deb
            verdicts.append(RECON_CLEAN if expected == cur else RECON_QUARANTINE_MATH)
        prev_bal = cur
    return verdicts
