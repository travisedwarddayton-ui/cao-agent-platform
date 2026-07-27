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

import os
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


def _min_ocr_conf() -> float:
    try:
        return max(0.0, float(os.environ.get("WININ_OCR_MIN_CONF", "0") or 0))
    except (TypeError, ValueError):
        return 0.0


# Letter→digit confusions tesseract makes on this table's numeric columns. Only
# applied to tokens sitting in a MONEY position that don't already parse as money
# and BECOME valid money after substitution — so a genuine word is never mangled,
# and the running-balance check still gates whether the rescue was correct.
_DIGIT_FIX = str.maketrans({
    "O": "0", "o": "0", "D": "0", "Q": "0",
    "l": "1", "I": "1", "i": "1", "|": "1",
    "S": "5", "s": "5", "B": "8", "Z": "2", "z": "2",
    "g": "9", "q": "9", "T": "7", "b": "6",
})


def _normalize_money(text: str) -> Optional[str]:
    """Return a valid ``N.NN`` money string, rescuing common OCR letter-for-digit
    confusions ("S.00"→"5.00", "1O.00"→"10.00", "l5.00"→"15.00"). Conservative:
    returns None unless the token is money or becomes money after substitution, so
    it never invents an amount from a real word. The running-balance arithmetic is
    the backstop — a wrong rescue fails reconciliation and stays quarantined."""
    if not text:
        return None
    if _RE_MONEY.match(text):
        return text
    cand = text.translate(_DIGIT_FIX)
    return cand if _RE_MONEY.match(cand) else None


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
        # P4.1 optional per-token confidence floor. Default 0.0 == keep everything
        # (current behavior); ops can raise WININ_OCR_MIN_CONF to drop sub-floor
        # noise on bad captures. Money digit-confusions are handled separately by
        # _normalize_money (rescue, don't drop), so this floor is a coarse knob.
        if conf < _min_ocr_conf():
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


# Left-x tolerance when snapping a data token to its header column. Text columns
# left-align, so a data token sits at ~the header's left-x; allow a little slack.
_CBU_ANCHOR_MARGIN = 20


def _header_x_positions(header_tokens: list[dict]) -> dict:
    """Left-x of each anchorable column header, from the OCR'd header row. Header
    and body share the same x origin (both crops use the same left edge), so these
    bound the DATA columns drift-invariantly — the fix for the two adjacent free
    -text columns (Description | Created by user) that content alone can't split.
    Fuzzy first-word match; a multi-word header ('Created by user') anchors on its
    first word ('created'). Returns {field: x_left}."""
    pos: dict = {}
    toks = sorted(header_tokens, key=lambda t: t.get("x", 0))
    for label, field in _HEADER_COLUMNS:
        if field in pos:
            continue
        key = label.split()[0][:5]              # 'creat','descr','ccy','credi',...
        for t in toks:
            tl = t.get("text", "").lower()
            if tl.startswith(key) or key in tl:
                pos[field] = t.get("x", 0)
                break
    return pos


# ── Content-anchored column assignment (drift/scale-invariant) ───────────────
#
# Fixed x-bands assume the captured table's horizontal origin AND column spacing
# match the calibration screenshot. They don't: proven 2026-07-23 on the real
# balhist_results.png, EVERY token fell a column off its band (transaction_id in
# value_date, USD in description, the money block ~200px left of its bands) and
# the parser returned 0 rows — while a different capture (juan_final.png) the
# bands WERE calibrated for parsed fine. The drift is non-uniform, so no single
# offset-shift fixes it. So assign by CONTENT + ORDER, which needs no absolute
# pixels and survives horizontal drift, zoom, and empty columns collapsing left.
_RE_TXID  = re.compile(r"^\d{6,9}$")
_RE_DATE  = re.compile(r"^\d{1,2}/\d{1,2}/\d{2,4}$")
_RE_MONEY = re.compile(r"^-?\d[\d,]*\.\d{2}$")
_RE_CCY   = re.compile(r"^[A-Za-z]{3}$")
_RE_REF   = re.compile(r"^[A-Za-z0-9]{1,4}[-/][A-Za-z0-9/\-]+$")
# Money columns in TABLE order (left→right). We right-anchor the parsed N.NN
# tokens onto the tail of this list, because the balance columns are the
# rightmost and always present; a missing leading debit/credit then can't shove
# a balance into the wrong field.
_MONEY_FIELDS = ["debit_amount", "credit_amount", "current_balance",
                 "withdrawal_balance", "trading_balance"]
_TXTYPE_WORDS = {"stake", "return", "account", "deposit", "top", "up", "bonus",
                 "refund", "payment", "withdrawal", "free", "bet", "cash", "out",
                 "void", "adjustment", "manual", "movil", "ach"}


def assign_row_columns(tokens: list[dict], header_x: Optional[dict] = None) -> dict:
    """Assign one table row's OCR tokens to columns by CONTENT + ORDER, with no
    dependence on absolute pixel bands. ``tokens`` = dicts with at least ``text``
    and ``x``. ``header_x`` (optional) = {field: header_left_x} from
    _header_x_positions; when given, the two adjacent free-text columns
    (description | created_by_user) are split on the 'Created by user' header x.
    Returns a field→string dict (missing cells are None).

    Anchors (robust): transaction_id = leftmost 6-9 digit int; value_date = first
    M/D/Y date; money columns = the N.NN tokens right-anchored onto
    [debit, credit, current_balance, withdrawal_balance, trading_balance]; ccy =
    the 3-letter currency. Middle text columns (tx_type/reference/ext/description/
    user) are filled best-effort from the tokens between the date and the money
    block. The reconciliation-critical fields (money + value_date + txid) are the
    ones anchored hardest."""
    toks = sorted(tokens, key=lambda t: t.get("x", 0))
    out: dict = {f: None for f, _, _ in BODY_COLUMN_BANDS}

    # transaction_id — leftmost long integer.
    for t in toks:
        if _RE_TXID.match(t["text"]):
            out["transaction_id"] = t["text"]
            break

    # value_date — first date token.
    date_i = None
    for i, t in enumerate(toks):
        if _RE_DATE.match(t["text"]):
            out["value_date"] = t["text"]
            date_i = i
            break

    # money columns — right-anchor the N.NN tokens onto the money-field tail.
    # _normalize_money rescues OCR letter-for-digit confusions ("S.00"→"5.00").
    money = []
    for t in toks:
        mv = _normalize_money(t["text"])
        if mv is not None:
            money.append(dict(t, text=mv))
    money.sort(key=lambda t: t["x"])
    take = money[-len(_MONEY_FIELDS):] if len(money) > len(_MONEY_FIELDS) else money
    for field, t in zip(reversed(_MONEY_FIELDS), reversed(take)):
        out[field] = t["text"]
    money_left_x = take[0]["x"] if take else None

    # ccy — the 3-letter currency just left of the money block.
    for t in toks:
        if _RE_CCY.match(t["text"]) and t["text"].upper() in ("USD", "EUR") \
                and (money_left_x is None or t["x"] <= money_left_x):
            out["ccy"] = t["text"]
            break

    # reference — first TR-/JO-/10- shaped token (not a date).
    ref_i = None
    for i, t in enumerate(toks):
        if _RE_REF.match(t["text"]) and not _RE_DATE.match(t["text"]):
            out["reference"] = t["text"]
            ref_i = i
            break

    # Middle text/short-num columns, from tokens between the date and the money
    # block (best-effort; these don't gate reconciliation).
    mid = [t for t in toks
           if (date_i is None or t["x"] > toks[date_i]["x"])
           and (money_left_x is None or t["x"] < money_left_x)
           and _normalize_money(t["text"]) is None and not _RE_CCY.match(t["text"])
           and t["text"] != out.get("reference")]
    # Header-anchored split of the two adjacent free-text columns (Description |
    # Created by user). Both left-align, so the 'Created by user' header's left-x
    # bounds its data column drift-invariantly. Without a header anchor we fall
    # back to lumping everything into description (prior behavior) so we never
    # regress the money/txid/date anchoring.
    # Boundary between Description and Created-by-user = MIDPOINT of their header
    # x's. The header LABEL left-edge sits ~30-100px RIGHT of the data column's
    # left-edge (measured on the real page: 'Created' header at 951, data username
    # at 921), so a small margin off x_cbu misses the data. The midpoint of the two
    # headers is drift-invariant and lands cleanly in the gap. Falls back to a
    # margin off x_cbu when the Description header wasn't read.
    x_desc = (header_x or {}).get("description")
    x_cbu = (header_x or {}).get("created_by_user")
    x_ccy = (header_x or {}).get("ccy")
    if x_desc is not None and x_cbu is not None:
        cbu_boundary = (x_desc + x_cbu) // 2
    elif x_cbu is not None:
        cbu_boundary = x_cbu - _CBU_ANCHOR_MARGIN
    else:
        cbu_boundary = None
    tx_words, desc_words, cbu_words, ext_val = [], [], [], None
    for t in mid:
        txt = t["text"]
        low = txt.lower()
        if _RE_REF.match(txt):
            continue
        if ext_val is None and re.fullmatch(r"\d{1,4}(?:/\d{1,4})?", txt) and (
                ref_i is not None and t["x"] > toks[ref_i]["x"]):
            ext_val = txt                      # short number/ratio just after reference
        elif low in _TXTYPE_WORDS:
            tx_words.append(txt)
        elif cbu_boundary is not None and t["x"] >= cbu_boundary \
                and (x_ccy is None or t["x"] < x_ccy):
            cbu_words.append(txt)              # right of the desc|created midpoint
        else:
            desc_words.append(txt)
    out["tx_type"] = " ".join(tx_words) or None
    out["ext_reference"] = ext_val
    out["description"] = " ".join(desc_words) or None
    out["created_by_user"] = " ".join(cbu_words) or None
    return out


def parse_ledger_table(image, *, row_tolerance: int = 6,
                       header_box=HEADER_BOX, body_box=BODY_BOX) -> list[RawLedgerRow]:
    """Parse a Balance-history results screenshot (full normalized page) into
    structured rows. Two-pass: header strip (presence check) → body strip → rows
    grouped by y → per-row content-anchored column assignment (drift-invariant)."""
    header_line = _ocr_box(image, header_box)
    joined = " ".join(t["text"].lower() for t in header_line)
    if "transaction" not in joined:
        return []
    header_x = _header_x_positions(header_line)   # for the description|created_by split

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
        vals = assign_row_columns(row, header_x=header_x)
        # A real row is anchored by a numeric Transaction ID.
        tid = (vals.get("transaction_id") or "").replace(" ", "")
        if not re.match(r"^\d{4,}$", tid):
            continue
        out.append(RawLedgerRow(
            transaction_id=tid,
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


_RE_VALUE_DATE = re.compile(r"^\d{1,2}/\d{1,2}/\d{4}$")


def row_shape_ok(row: RawLedgerRow) -> tuple[bool, str]:
    """Is each field the SHAPE its column promises? Returns (ok, reason).

    The running-balance check validates arithmetic across the money columns and
    nothing else, so a column-assignment slip in the text columns passes it
    silently. Live evidence (customer 7872062807, 2026-07-27): value_date held
    "07/18/2026 Account" and "Stake 07/21/2026" — tx_type tokens landed in the
    date band — on rows that were stored 'clean'. Because value_date feeds the
    ATH +/-15min proximity match, such a row can produce a confidently WRONG
    reconciliation, which is worse than a refusal. Shape-checking makes that
    class of OCR error fail closed like every other untrusted read.

    Deliberately narrow: only fields with a machine-checkable form are asserted,
    and an EMPTY optional field is not a defect (Returns legitimately carry no
    description). This must not quarantine rows for being sparse.
    """
    tid = (row.transaction_id or "").strip()
    if not tid or not tid.isdigit():
        return False, f"transaction_id not numeric: {tid!r}"
    vd = (row.value_date or "").strip()
    if vd and not _RE_VALUE_DATE.match(vd):
        return False, f"value_date not MM/DD/YYYY: {vd!r}"
    ccy = (row.ccy or "").strip()
    if ccy and (len(ccy) > 5 or not ccy.isalpha()):
        return False, f"ccy not a currency code: {ccy!r}"
    return True, ""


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
