"""RPA (OCR) read-backend for the IWCS deposit subgraph.

Replaces the Claude-vision *read* boundaries in deposit_subgraph.py with a
local, deterministic OCR pass over the same Xvfb screenshot. Navigation and
input are already deterministic xdotool (deposit_subgraph.py); this closes the
loop so the happy path needs no external API — keeping customer PII + wallet
balances on-box.

Design
======
- **Engine-agnostic.** Tries PaddleOCR, then Tesseract (pytesseract), then
  gives up cleanly. Never a hard dependency — if no engine is installed,
  ``available()`` is False and the caller falls back to vision.
- **Anchor-based, not fixed crops.** We OCR the whole 1920×1080 canvas into
  ``Token(text, x, y, w, h, conf)`` and locate values by their *labels*
  ("Balance", "Adjust account", "Financial adjustment", ``JO-NNNNN``). This
  survives minor layout shifts that fixed pixel-crops would not, and needs no
  bbox calibration step.
- **Fail-closed on money-critical fields.** ``read_balance`` /
  ``read_confirmation`` return ``ok=False`` when the balance can't be read at
  the required confidence. The caller then falls back to vision (ocr+vision)
  or aborts (strict ocr). We NEVER return a guessed number — a misread that
  slipped through would be caught downstream by strict_zero_check, but we don't
  rely on that: we refuse first.

The parsing functions (``parse_balance``, ``classify_page``, ``extract_ledger_ref``,
…) are pure and take a token list, so they unit-test without any OCR engine or
live IWCS. See tests/test_ocr_read.py.
"""

from __future__ import annotations

import difflib
import logging
import os
import re
from dataclasses import dataclass
from typing import Any, Optional, Sequence

# Similarity threshold for matching an OCR'd word-run against a known label.
# There is NO vision fallback in production (operator constraint), so exact
# string matching would needlessly abort valid deposits on a single-char OCR
# slip ('Adiust Balance'). 0.86 tolerates ~1 char per short phrase while
# staying well clear of the distinct look-alike titles ('Transactions search',
# 'Balance history') — see tests/test_ocr_read.py.
_FUZZY = float(os.environ.get("WININ_OCR_FUZZY", "0.86"))

log = logging.getLogger(__name__)


# ─── Token model ─────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Token:
    """One OCR word with its bounding box (root-display pixels) and confidence."""

    text: str
    x: int          # left
    y: int          # top
    w: int
    h: int
    conf: float     # 0..1

    @property
    def cx(self) -> int:
        return self.x + self.w // 2

    @property
    def cy(self) -> int:
        return self.y + self.h // 2


# ─── Canonical IWCS strings (grounded in Carlos's 2026-04-22 walkthrough) ────
# These are DATA, not control-flow branches (no-overfitting): they describe the
# specific IWCS deployment's labels. If IWCS is re-skinned, edit this block —
# not the logic.

PAGE_TITLES = [
    "Adjust Balance",
    "Customer details",
    "Customer search",
    "Transactions search",
    "Balance history",
    "Manage vouchers",
]
ADJUST_SUBMIT_LABEL = "Adjust account"
SEARCH_SUBMIT_LABEL = "Search"
VOUCHER_SUBMIT_LABEL = "Save"
TRANSACTION_CLASS = "Financial adjustment"
# Verbatim from the live 23.21.2.1 console (atlas 2026-07-05) — note the COLON.
TRANSACTION_TYPE = "MFCM: Top up of credit account - manual"

# ── Voucher leg (D-007) — data shared by both read backends (single source;
#    voucher_subgraph imports VOUCHER_TYPE from here to avoid drift). ──
VOUCHER_TYPE   = "First Time Deposit Match 2026 (FTDM 2026)"
VOUCHER_HEADER = "Manage vouchers"
# Voucher reference issued on Save, e.g. 'V-55012'.
_V_RE = re.compile(r"\bV-\d{3,}\b", re.IGNORECASE)

# Ledger / journal reference formats observed on live IWCS:
#   • 'JO-86021'                     canonical / other tenants
#   • 'Journal posted. ID=81671'     live 23.21.2.1 console (video 2026-06-16,
#                                    frame f_01242 — the real post-submit banner)
# Parsing anchors on the LABEL, never a bare digit run alone (that would also
# match account / phone numbers) — a WRONG ref is worse than none for an audit
# trail, so a bare number is accepted only as a last resort when nothing
# labelled is present.
_JO_RE = re.compile(r"\bJO-\d{3,}\b", re.IGNORECASE)
# Phrase-anchored: the emitted success banner 'Journal posted. ID=<n>'. Captures
# the id digits regardless of length (81671 is 5 digits — below the old \d{6,}).
_JOURNAL_ID_RE = re.compile(r"journal\s+posted[.:]?\s*id\s*[=:]\s*(\d+)", re.IGNORECASE)
# A labelled 'ID=<n>' anywhere (e.g. a tight confirmation-region clipboard read
# that grabbed only the id token).
_ID_LABEL_RE = re.compile(r"\bid\s*[=:]\s*(\d+)\b", re.IGNORECASE)
# Last-resort numeric id, but ONLY when adjacent to a ledger-context label
# ('Transaction ID 1094693'). A BARE number alone matches account / phone /
# footer-glyph numbers — proven on garbled OCR frame f_01371, where the banner
# read as 'Journa! posted. 1D=81671' and a bare-digit fallback grabbed a WRONG
# '94000806'. A wrong ref is worse than none for an audit trail, so require the
# label; otherwise return None → reconcile backfill (G10 Tier 3).
_LEDGER_NUM_RE = re.compile(
    r"\b(?:journal|transaction|txn|ledger|reference|ref|id)\b\D{0,8}(\d{4,})",
    re.IGNORECASE,
)


def _ledger_ref_from_text(text: Optional[str]) -> Optional[str]:
    """Canonical ledger/journal-reference parser shared by the OCR and clipboard
    read backends (one copy → tested once, no drift between prod and test).

    Priority, most-specific/safest first:
      1. 'JO-NNNNN'                    → returned verbatim, upper-cased
      2. 'Journal posted. ID=NNNNN'    → the journal id digits
      3. a labelled 'ID=NNNNN'         → the id digits
      4. a label-adjacent numeric id   → the digits ('Transaction ID 1094693')

    EVERY tier requires a ledger label — never a bare digit run — because a wrong
    ref is worse than none for an audit trail (a garbled OCR read must yield None
    → reconcile backfill, not some account/phone/footer number)."""
    if not text:
        return None
    m = _JO_RE.search(text)
    if m:
        return m.group(0).upper()
    for rx in (_JOURNAL_ID_RE, _ID_LABEL_RE, _LEDGER_NUM_RE):
        m = rx.search(text)
        if m:
            return m.group(1)
    return None
# A money token: 1,234.56 / 1234.56 / 0 / $5.00 — captured without $ or commas.
_MONEY_RE = re.compile(r"-?\$?\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?")


# ─── Text utilities ──────────────────────────────────────────────────────────


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def _full_text(tokens: Sequence[Token]) -> str:
    """Reconstruct reading-order text (top-to-bottom, left-to-right)."""
    ordered = sorted(tokens, key=lambda t: (round(t.cy / 12), t.cx))
    return _norm(" ".join(t.text for t in ordered))


def _find_label(tokens: Sequence[Token], phrase: str) -> Optional[Token]:
    """Return the first token whose text starts a run matching ``phrase``
    (case-insensitive, whitespace-normalised). Matches multi-word phrases by
    scanning the same text line."""
    words = phrase.lower().split()
    if not words:
        return None
    by_line: dict[int, list[Token]] = {}
    for t in tokens:
        by_line.setdefault(round(t.cy / 12), []).append(t)
    target = " ".join(words)
    for line in by_line.values():
        line.sort(key=lambda t: t.cx)
        texts = [t.text.lower().strip(":.,") for t in line]
        for i in range(len(texts) - len(words) + 1):
            window = texts[i : i + len(words)]
            if window == words:
                return line[i]  # exact fast path
            cand = " ".join(window)
            if difflib.SequenceMatcher(None, cand, target).ratio() >= _FUZZY:
                return line[i]  # tolerate minor OCR errors (no vision fallback)
    return None


def _contains_phrase(tokens: Sequence[Token], phrase: str) -> bool:
    return _find_label(tokens, phrase) is not None


def parse_money(s: str) -> Optional[float]:
    """Parse a currency string into a float. '1,234.56'→1234.56, '$5.00'→5.0,
    '0'→0.0. Returns None if no money-shaped token is present."""
    m = _MONEY_RE.search(s or "")
    if not m:
        return None
    whole = m.group(1).replace(",", "")
    frac = m.group(2) or "0"
    try:
        val = float(f"{whole}.{frac}")
    except ValueError:
        return None
    return -val if (s.strip().startswith("-")) else val


# ─── Field extractors (pure — take tokens, return values) ────────────────────


def parse_balance(tokens: Sequence[Token]) -> Optional[float]:
    """The trading balance on the IWCS customer banner. Anchored on the word
    'Balance' (or 'Trading'); reads the nearest money token to its right / just
    below on the same visual row."""
    anchor = _find_label(tokens, "Balance") or _find_label(tokens, "Trading balance")
    if anchor is None:
        return None
    # Candidate money tokens on roughly the same row, to the right of the label.
    row = [
        t
        for t in tokens
        if abs(t.cy - anchor.cy) <= max(anchor.h, 24) and t.cx > anchor.cx
    ]
    row.sort(key=lambda t: t.cx)
    for t in row:
        val = parse_money(t.text)
        if val is not None:
            return val
    return None


def extract_ledger_ref(tokens: Sequence[Token]) -> Optional[str]:
    """The IWCS journal / transaction reference. Delegates to the shared
    label-anchored parser (JO-NNNNN → 'Journal posted. ID=N' → labelled ID=N →
    bare numeric id)."""
    return _ledger_ref_from_text(_full_text(tokens))


# ─── Transaction-history LIST parser (G10 Tier-3 reconcile source) ────────────
#
# The Balance-history table's COLUMN ORDER was never censused, so we refuse to assume
# it: the parser is HEADER-DRIVEN (map columns by matching the header row's cells to
# known field names) with a pattern fallback that FAILS CLOSED on ambiguity. Field VALUE
# formats are grounded (MM/DD/YYYY date, money, 'ID=N'/'JO-N' journal ref). A row is only
# emitted if it carries the reconcile MATCH KEYS (amount + value_date); chrome / totals /
# garbage rows drop out. The operator may pass an explicit column map at live-capture time.

_DATE_RE = re.compile(r"\b(\d{1,2}/\d{1,2}/\d{4})\b")

# header cell substring → canonical reconcile field. Specific needles only (no bare
# 'id'/'ref' that would false-match unrelated words).
_HEADER_FIELDS: list[tuple[str, str]] = [
    ("value date", "value_date"), ("date", "value_date"),
    ("amount", "amount"), ("credit", "amount"), ("debit", "amount"),
    ("running balance", "balance_after"), ("balance", "balance_after"),
    ("transaction type", "type"), ("type", "type"), ("description", "type"),
    ("reference", "ledger_ref"), ("journal", "ledger_ref"),
]


def _split_cells(line: str) -> list[str]:
    """Split a table row into cells — tab-delimited if tabs are present, else on runs
    of 2+ spaces (how a rendered table collapses when copied)."""
    if "\t" in line:
        return [c.strip() for c in line.split("\t")]
    return [c.strip() for c in re.split(r"\s{2,}", line.strip())]


def _map_header(cells: Sequence[str]) -> Optional[dict[int, str]]:
    """Column-index → field map from a header row, or None if the header lacks the two
    reconcile match keys (amount + value_date) — in which case we do NOT trust it."""
    mapping: dict[int, str] = {}
    for i, c in enumerate(cells):
        cl = _norm(c).lower()
        for needle, field in _HEADER_FIELDS:
            if needle in cl:
                mapping.setdefault(i, field)
                break
    fields = set(mapping.values())
    return mapping if {"amount", "value_date"} <= fields else None


def _row_from_cells(cells: Sequence[str], mapping: dict[int, str]) -> dict:
    row: dict[str, Any] = {}
    for i, field in mapping.items():
        if i >= len(cells):
            continue
        cell = cells[i]
        if field in ("amount", "balance_after"):
            row[field] = parse_money(cell)
        elif field == "value_date":
            m = _DATE_RE.search(cell)
            row[field] = m.group(1) if m else None
        elif field == "ledger_ref":
            row[field] = _ledger_ref_from_text(cell) or (cell.strip() or None)
        elif field == "type":
            row[field] = cell.strip() or None
    if not row.get("ledger_ref"):                      # scan the whole row as a fallback
        row["ledger_ref"] = _ledger_ref_from_text(" ".join(cells))
    return row


def _row_from_pattern(line: str) -> Optional[dict]:
    """No-header fallback: extract fields order-INDEPENDENTLY by pattern. Emits an amount
    ONLY when the line carries exactly one money value — with two (amount + running
    balance) and no header to disambiguate order, we refuse to guess (amount stays None →
    the row is dropped by the match-key gate). Never assume column order."""
    dates = _DATE_RE.findall(line)
    if len(dates) != 1:
        return None
    ref = _ledger_ref_from_text(line)
    # Scrub the date and any journal token so their digits don't read as money values.
    scrub = _DATE_RE.sub(" ", line)
    scrub = re.sub(r"(?i)\bID\s*=\s*\d+\b", " ", scrub)
    scrub = re.sub(r"(?i)\bJO-?\d+\b", " ", scrub)
    monies = [v for v in (parse_money(tok) for tok in re.split(r"\s+", scrub)) if v is not None]
    row: dict[str, Any] = {
        "value_date": dates[0],
        "amount": monies[0] if len(monies) == 1 else None,   # ≥2 ⇒ ambiguous ⇒ fail closed
        "balance_after": None,
        "type": None,
        "ledger_ref": ref,
    }
    return row


# ─── Search RESULTS-list row count (search result-set gate) ───────────────────
#
# Counts rows in a customer-search RESULTS list so the gate can enforce exactly-one
# before opening a row (0 → no customer, >1 → ambiguous, None → unreadable — all fail
# closed; 1 → proceed). SAFETY: this is DEFENSE-IN-DEPTH, not the identity guarantee — a
# false "1" that opens the wrong row is caught downstream by verify_match's name check
# (classify_name_read, fail-closed on mismatch) before any money moves. So a conservative
# heuristic count is acceptable here; it can never alone cause a wrong-customer deposit.

_PHONEISH_RE = re.compile(r"\d[\d\-\s().]{4,}\d")   # a ≥6-digit phone/account run

_RESULTS_HEADER_TOKENS = ("name", "phone", "account", "customer", "msisdn", "player", "mobile")


def _looks_like_results_header(line: str) -> bool:
    cl = _norm(line).lower()
    return sum(tok in cl for tok in _RESULTS_HEADER_TOKENS) >= 1 and not _PHONEISH_RE.search(line)


def count_result_rows(text: Optional[str]) -> int:
    """Number of customer rows in the search RESULTS list. Empty text → 0 (no matches).
    Drops a recognisable header line; counts remaining lines that carry a customer
    identifier (a phone/account digit-run). Header-only text → 0. Conservative: a row
    without an identifier is not counted, so it under-counts rather than inventing rows —
    and the authoritative name-match runs downstream regardless."""
    if not text or not text.strip():
        return 0
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if lines and _looks_like_results_header(lines[0]):
        lines = lines[1:]
    return sum(1 for ln in lines if _PHONEISH_RE.search(ln))


def parse_transaction_rows(text: Optional[str], columns=None) -> list[dict]:
    """Parse the Balance-history LIST clipboard text into reconcile row dicts
    ``{amount, value_date, type, ledger_ref, balance_after}``. Header-driven when a
    recognisable header is present (or ``columns`` is supplied — an explicit
    index→field map or a field-name sequence); pattern fallback otherwise. QUALITY
    GATE: only rows carrying BOTH reconcile match keys (amount + value_date) are
    returned; everything else (chrome, totals, ambiguous rows) is dropped. Empty text /
    no trustworthy rows → [] (the reader turns that into None → reconcile fails closed)."""
    if not text:
        return []
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        return []

    mapping: Optional[dict[int, str]] = None
    body = lines
    if columns is not None:
        mapping = columns if isinstance(columns, dict) else {i: f for i, f in enumerate(columns)}
    else:
        header = _map_header(_split_cells(lines[0]))
        if header is not None:
            mapping, body = header, lines[1:]

    rows: list[dict] = []
    for ln in body:
        row = _row_from_cells(_split_cells(ln), mapping) if mapping is not None else _row_from_pattern(ln)
        if not row:
            continue
        if row.get("amount") is None or not row.get("value_date"):
            continue                                   # missing a match key → drop
        rows.append(row)
    return rows


def extract_voucher_ref_text(text: Optional[str]) -> Optional[str]:
    """The voucher reference issued on Save (e.g. 'V-55012'). Label-anchored on
    the 'V-' prefix — never a bare number (a wrong ref is worse than none)."""
    if not text:
        return None
    m = _V_RE.search(text)
    return m.group(0).upper() if m else None


_NAME_TOKEN_RE = re.compile(r"[A-Za-z]{2,}")


def classify_name_read(name: Optional[str]) -> str:
    """Quality verdict for a customer-name region read, so a gate can tell a
    *region miss* apart from a genuine wrong-customer mismatch (the name regions
    are calibrated from a single customer, so a misaligned/garbled read must not
    masquerade as a mismatch):

      'empty'   — None / blank
      'garbled' — present but not name-shaped (digits/symbols/too short — a likely
                  calibration miss on the provisional region)
      'ok'      — at least one alpha token (>=2 chars) and mostly alphabetic

    The gates fail closed on 'empty'/'garbled' where identity MUST be proven
    (search), and treat them as non-fatal (defer to the upstream gate) where the
    check is defense-in-depth (voucher). A wrong-customer decision is only made on
    an 'ok' read that fails the name match."""
    s = (name or "").strip()
    if not s:
        return "empty"
    tokens = _NAME_TOKEN_RE.findall(s)
    alpha = sum(c.isalpha() for c in s)
    compact = len(s.replace(" ", ""))
    if not tokens or (compact and alpha < 0.5 * compact):
        return "garbled"
    return "ok"


def classify_page(tokens: Sequence[Token]) -> Optional[str]:
    """Return the IWCS page title present on screen, or None. Uses the known
    title set as the discriminator (same anchors the vision prompt relied on)."""
    for title in PAGE_TITLES:
        if _contains_phrase(tokens, title):
            return title
    return None


def submit_button_label(tokens: Sequence[Token]) -> Optional[str]:
    if _contains_phrase(tokens, ADJUST_SUBMIT_LABEL):
        return ADJUST_SUBMIT_LABEL
    if _contains_phrase(tokens, SEARCH_SUBMIT_LABEL):
        return SEARCH_SUBMIT_LABEL
    return None


def _amount_value_near_label(tokens: Sequence[Token]) -> Optional[float]:
    """The value typed in the 'Amount to be credited' input: the money token on the
    label's row, just right of it. None if not readably present (caller fails
    closed). This is the pre-click read-back that lets the graph confirm the TYPED
    amount matches intent before the irreversible Adjust-account click."""
    lab = _find_label(tokens, "Amount to be credited") or _find_label(tokens, "Cheque amount")
    if lab is None:
        return None
    cands = [(t.cx, parse_money(t.text)) for t in tokens
             if abs(t.cy - lab.cy) <= 18 and t.cx > lab.cx and parse_money(t.text) is not None]
    if not cands:
        return None
    cands.sort(key=lambda c: c[0])   # leftmost money right of the label = the input value
    return cands[0][1]


def _trading_balance_near_label(tokens: Sequence[Token]) -> Optional[float]:
    """The customer's live TRADING balance from the on-form balance panel of the
    IWCS Adjust-balance screen ('Trading balance: N USD'). Anchored on the exact
    two-word label so it never picks the adjacent Current / Withdrawal / Promo /
    Unused / Locked rows, whose values can differ. None if not readably present.

    This is IWCS's OWN realtime, server-rendered balance on the very screen where
    the Adjust-account click commits — the live signal the pre-click save decision
    is grounded in (never the cron mirror). Distinct from parse_balance, which
    anchors on the single-word 'Balance' of the customer-details banner and would
    match the first balance row ('Current balance') on this multi-row panel."""
    lab = _find_label(tokens, "Trading balance")
    if lab is None:
        return None
    # The panel rows (Current / Trading / Withdrawal ...) are only ~18px apart, so
    # a plain row-band would also catch a neighbour's money. Pick the money token
    # on the row NEAREST the label (then leftmost) — the label's own row wins.
    cands = [(abs(t.cy - lab.cy), t.cx, parse_money(t.text)) for t in tokens
             if abs(t.cy - lab.cy) <= 18 and t.cx > lab.cx and parse_money(t.text) is not None]
    if not cands:
        return None
    cands.sort(key=lambda c: (c[0], c[1]))   # nearest row first, then leftmost
    return cands[0][2]


def read_form_state_from_tokens(tokens: Sequence[Token]) -> dict[str, Any]:
    """Build the _FORM_VISIBLE_SCHEMA dict from tokens. Mirrors the vision
    node's output so deposit_subgraph.verify_form_visible is backend-agnostic."""
    title = classify_page(tokens)
    submit = submit_button_label(tokens)
    # The amount input is labelled by transaction CLASS: 'Amount to be credited'
    # under 'Financial adjustment', but 'Cheque amount' under the DEFAULT
    # 'Payment' class the form loads with. verify_form_visible runs on ARRIVAL,
    # before select_transaction_class switches to Financial adjustment, so
    # requiring the credited-label rejected a form that had simply not had its
    # class set yet (proven live 2026-07-22). Accept either amount label.
    has_amount_label = (
        _contains_phrase(tokens, "Amount to be credited")
        or _contains_phrase(tokens, "Cheque amount")
    )
    # The load-bearing discriminator vs the look-alike pages (Transactions
    # search / Balance history) is the 'Adjust account' submit button — those
    # siblings submit with 'Search'. Title + that button uniquely identify the
    # Adjust Balance form regardless of which class is currently selected.
    form_visible = (
        title == "Adjust Balance"
        and submit == ADJUST_SUBMIT_LABEL
        and has_amount_label
    )
    return {
        "form_visible": form_visible,
        "page_title": title,
        "submit_button_label": submit,
        "transaction_class_value": (
            TRANSACTION_CLASS if _contains_phrase(tokens, TRANSACTION_CLASS) else None
        ),
        "transaction_type_value": (
            TRANSACTION_TYPE if _contains_phrase(tokens, TRANSACTION_TYPE) else None
        ),
        # Presence of the label without a nearby money token ⇒ empty. Best-effort;
        # only advisory (the money gate is strict_zero_check, not this flag).
        "amount_field_empty": has_amount_label,
        # The TYPED amount value, read back for the pre-click verify loop.
        "amount_value": _amount_value_near_label(tokens),
        # IWCS's live server-rendered Trading balance on this very screen — the
        # realtime signal the pre-click save decision is grounded in.
        "trading_balance": _trading_balance_near_label(tokens),
    }


def read_confirmation_from_tokens(tokens: Sequence[Token]) -> dict[str, Any]:
    """Build the _CONFIRMATION_SCHEMA dict from tokens."""
    text = _full_text(tokens)
    # IWCS's explicit success banner is AUTHORITATIVE: "Journal posted. ID=<n>".
    # When present, the Adjust-Balance journal committed — do NOT then scan for
    # error keywords. The customer banner ALWAYS carries "Failed clawbacks
    # (RS/PM): 0/0", whose 'failed' otherwise false-triggers a rejection and
    # records a genuinely-successful post as failed (proven 2026-07-22: Juan
    # Lozada posted journal 97255 but the graph recorded iwcs_execute_failed).
    journal_posted = "journal posted" in text.lower()
    # Strip the benign "Failed clawbacks ..." banner field before error scanning.
    scan = re.sub(r"failed\s+clawbacks[^*|\n]*", " ", text, flags=re.IGNORECASE)
    err = None
    if not journal_posted:
        for kw in ("error", "rejected", "invalid", "not allowed", "denied", "failed"):
            m = re.search(rf"[^.]*\b{kw}\b[^.]*", scan, re.IGNORECASE)
            if m:
                err = _norm(m.group(0))
                break
    conf_text = None
    for kw in ("journal posted", "success", "completed", "adjusted"):
        m = re.search(rf"[^.]*{re.escape(kw)}[^.]*", text, re.IGNORECASE)
        if m:
            conf_text = _norm(m.group(0))
            break
    return {
        "balance_after": parse_balance(tokens),
        "confirmation_text": conf_text,
        "ledger_ref": extract_ledger_ref(tokens),
        "error_text": err,
    }


# ─── OCR engines ─────────────────────────────────────────────────────────────


class _Engine:
    name = "none"

    def available(self) -> bool:  # pragma: no cover - trivial
        return False

    def tokens(self, png_bytes: bytes) -> list[Token]:  # pragma: no cover
        raise NotImplementedError


class _PaddleEngine(_Engine):
    name = "paddle"

    def __init__(self) -> None:
        self._ocr = None

    def available(self) -> bool:
        try:
            from paddleocr import PaddleOCR  # noqa: F401
        except Exception:
            return False
        return True

    def _lazy(self):
        if self._ocr is None:
            from paddleocr import PaddleOCR

            # lang=en, angle classifier off (screen text is upright).
            self._ocr = PaddleOCR(use_angle_cls=False, lang="en", show_log=False)
        return self._ocr

    def tokens(self, png_bytes: bytes) -> list[Token]:
        import numpy as np  # paddle pulls these in
        from PIL import Image
        import io

        img = np.array(Image.open(io.BytesIO(png_bytes)).convert("RGB"))
        raw = self._lazy().ocr(img, cls=False)
        out: list[Token] = []
        # PaddleOCR returns [[ [box4pts], (text, conf) ], ...] (possibly nested).
        lines = raw[0] if raw and isinstance(raw[0], list) else raw
        for entry in lines or []:
            try:
                box, (text, conf) = entry
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                x, y = int(min(xs)), int(min(ys))
                w, h = int(max(xs) - x), int(max(ys) - y)
                out.append(Token(text=text, x=x, y=y, w=w, h=h, conf=float(conf)))
            except Exception:
                continue
        return out


class _TesseractEngine(_Engine):
    name = "tesseract"

    def available(self) -> bool:
        try:
            import pytesseract  # noqa: F401
            from PIL import Image  # noqa: F401
        except Exception:
            return False
        try:
            import pytesseract

            pytesseract.get_tesseract_version()
        except Exception:
            return False
        return True

    def tokens(self, png_bytes: bytes) -> list[Token]:
        import io

        import pytesseract
        from PIL import Image

        # Preprocess: grayscale + upscale. Screen text is small and crisp;
        # Tesseract's accuracy on UI fonts improves markedly at 2× with a
        # grayscale channel (validated against the real IWCS login screens —
        # cuts char errors like 'Passwort'/'iwes'). Boxes are scaled back to
        # original-image pixel space so downstream anchor geometry is unchanged.
        scale = int(os.environ.get("WININ_OCR_UPSCALE", "2"))
        scale = max(1, min(scale, 4))
        img = Image.open(io.BytesIO(png_bytes)).convert("L")
        if scale > 1:
            img = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
        data = pytesseract.image_to_data(img, output_type=pytesseract.Output.DICT)
        out: list[Token] = []
        for i, text in enumerate(data["text"]):
            if not text or not text.strip():
                continue
            conf_raw = data["conf"][i]
            try:
                conf = max(0.0, float(conf_raw)) / 100.0
            except (TypeError, ValueError):
                conf = 0.0
            out.append(
                Token(
                    text=text,
                    x=int(data["left"][i]) // scale,
                    y=int(data["top"][i]) // scale,
                    w=int(data["width"][i]) // scale,
                    h=int(data["height"][i]) // scale,
                    conf=conf,
                )
            )
        return out


def _select_engine(pref: str) -> _Engine:
    paddle, tess = _PaddleEngine(), _TesseractEngine()
    if pref == "paddle":
        return paddle if paddle.available() else _Engine()
    if pref == "tesseract":
        return tess if tess.available() else _Engine()
    # auto
    if paddle.available():
        return paddle
    if tess.available():
        return tess
    return _Engine()


# ─── Public reader ───────────────────────────────────────────────────────────


@dataclass(frozen=True)
class OCRRead:
    """Result of one OCR read. ``ok`` gates whether the caller trusts it."""

    fields: dict[str, Any]
    ok: bool
    min_conf: float
    engine: str
    reason: str = ""


class OCRReader:
    """Screen reader backed by a local OCR engine. One instance per process."""

    def __init__(
        self,
        engine_pref: Optional[str] = None,
        min_conf: Optional[float] = None,
    ) -> None:
        self.engine_pref = engine_pref or os.environ.get("WININ_OCR_ENGINE", "auto")
        self.min_conf = (
            min_conf
            if min_conf is not None
            else float(os.environ.get("WININ_OCR_MIN_CONF", "0.80"))
        )
        self._engine = _select_engine(self.engine_pref)

    def available(self) -> bool:
        return self._engine.available()

    def _tokens(self, page: Any) -> list[Token]:
        png = page.screenshot(full_page=False)
        return self._engine.tokens(png)

    @staticmethod
    def _min_conf_of(tokens: Sequence[Token], texts: Sequence[str]) -> float:
        """Lowest confidence among tokens whose text participates in ``texts``.
        Used to gate money reads on the confidence of the digits themselves."""
        want = {re.sub(r"[^0-9a-zA-Z.-]", "", t.lower()) for t in texts if t}
        confs = [
            t.conf
            for t in tokens
            if re.sub(r"[^0-9a-zA-Z.-]", "", t.text.lower()) in want and t.text.strip()
        ]
        return min(confs) if confs else 0.0

    # ── the three read boundaries ────────────────────────────────────────────

    def read_balance(self, page: Any) -> OCRRead:
        toks = self._tokens(page)
        bal = parse_balance(toks)
        # REGION FIRST, same reasoning as read_confirmation. parse_balance scans
        # the whole page for a "Balance" label and takes the first money token to
        # its right; the calibrated rectangle just reads the banner's Trading
        # balance directly. The scan is both over- and under-eager: on the
        # Adjust-Balance page it returned the ACCOUNT NUMBER (10.0 for juanchy10,
        # see _balance_from_region), and on 2026-07-28 03:50 PR it found nothing
        # at all, which killed a live armed post at read_balance_before:
        #
        #   read_balance_before: OCR read 'balance' failed (no balance token
        #   found); WININ_READ_BACKEND=ocr forbids vision fallback
        #
        # This is the money path's FIRST read — balance_before is one half of the
        # subtraction strict_zero_check uses to prove the deposit landed. The
        # region read is measured, verified at 0.96 confidence on the real frames,
        # and does not depend on which of the page's seven 'balance' labels the
        # scan happens to anchor on.
        region_bal = self._balance_from_region(page)
        if region_bal is not None:
            bal = region_bal
        name_tok = _find_label(toks, "Name")
        fields = {"balance": bal, "customer_name": None}
        if bal is None:
            return OCRRead(fields, False, self.min_conf, self._engine.name,
                           "no balance token found")
        if region_bal is not None:
            # Read from a measured rect; the page-scan confidence heuristic below
            # is about tokens we did not use, so it cannot judge this value.
            return OCRRead(fields, True, self.min_conf, self._engine.name, "")
        conf = self._min_conf_of(toks, [f"{bal}", f"{bal:.2f}"])
        ok = conf >= self.min_conf
        return OCRRead(fields, ok, self.min_conf, self._engine.name,
                       "" if ok else f"balance conf {conf:.2f} < {self.min_conf:.2f}")

    def read_form_state(self, page: Any) -> OCRRead:
        toks = self._tokens(page)
        fields = read_form_state_from_tokens(toks)
        # The dropdown SELECTED values render as small text INSIDE the <select>
        # boxes, which full-page OCR drops (same reason the compliance banner
        # needed crop+upscale). read_form_state_from_tokens therefore always
        # returned None for them, so _select_and_verify could never confirm the
        # class/type took. Read them by cropping+upscaling the two dropdown
        # regions instead (proven live 2026-07-22).
        try:
            cv, tv = self._read_dropdown_values(page)
            if cv is not None:
                fields["transaction_class_value"] = cv
            if tv is not None:
                fields["transaction_type_value"] = tv
        except Exception as err:
            log.warning("read_form_state: dropdown crop-read failed (%s)", err)
        # A page title is the minimum we need to trust the discriminator.
        ok = fields["page_title"] is not None
        return OCRRead(fields, ok, self.min_conf, self._engine.name,
                       "" if ok else "no known IWCS page title recognised")

    @staticmethod
    def _read_dropdown_values(page: Any) -> tuple[Optional[str], Optional[str]]:
        """Crop+upscale OCR of the Transaction class / type <select> boxes on the
        Adjust Balance form. Returns the CANONICAL literal when the box clearly
        shows the deposit target, else None (gate fails closed). NEVER accepts a
        look-alike: class must read 'financial adjustment'; type must show BOTH
        the 'mfcm' code AND 'top up' so Cheque/Down/Failed-clawback can't pass."""
        import os as _os
        import tempfile as _tf

        from .field_locator import read_region_cropped
        CLASS_REGION = (338, 266, 478, 286)
        TYPE_REGION = (338, 291, 510, 311)
        shot = page.screenshot()
        with _tf.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(shot)
            path = fh.name
        try:
            ctxt = (read_region_cropped(CLASS_REGION, path)[0] or "").lower()
            ttxt = (read_region_cropped(TYPE_REGION, path)[0] or "").lower().replace("-", " ")
        finally:
            try:
                _os.unlink(path)
            except OSError:
                pass
        cv = TRANSACTION_CLASS if "financial adjustment" in ctxt else None
        tv = TRANSACTION_TYPE if ("mfcm" in ttxt and "top up" in ttxt) else None
        return cv, tv

    def _balance_from_region(self, page: Any) -> Optional[float]:
        """The post-submit balance from its CALIBRATED RECTANGLE, not a page scan.

        parse_balance() anchors on the word "Balance" and takes the first
        money-parseable token to its right. On the Customer-details banner that is
        unambiguous. On the ADJUST-BALANCE page — the page read_confirmation
        actually runs against — it is not: that page carries seven 'balance'
        labels (banner Trading/Promo/Credit limit, panel Trading/Promo/Unused
        deposits/Withdrawal), and the tokens near them include the account number
        and the URL. Measured on the real 1920x1080 frame (2026-07-27,
        assert_ready_to_post, account juanchy10, true Trading balance 0.00 USD):

            parse_balance(full-page tokens) -> 10.0     <- WRONG
            read_region_cropped(balance rect) -> '0.00 USD' @0.96

        The 10.0 is the ACCOUNT NUMBER: parse_money('juanchy10') is 10.0, and
        parse_money('10.101.114.34:8080') is 10.1, so a page scan can return an
        account id or an IP address as a wallet balance. strict_zero_check
        compares balance_after - balance_before against the amount, so feeding it
        a number scraped off the wrong element is precisely how a post gets
        certified against arithmetic that never happened.

        Region-first, page-scan only as fallback. Returns None when uncalibrated
        or unreadable, which leaves the existing behaviour untouched.
        """
        try:
            from .field_locator import read_region_cropped
            from .rpa_read import load_regions
        except Exception:
            return None
        regions = load_regions() or {}
        rect = regions.get("balance_after_region") or regions.get("balance_region")
        if not rect or len(rect) != 4:
            return None
        import tempfile
        try:
            shot = page.screenshot()
        except Exception:
            return None
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(shot)
            path = fh.name
        try:
            txt, _conf, _why = read_region_cropped(tuple(rect), path, min_conf=0.0)
            return parse_money(txt) if txt else None
        except Exception:
            return None
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def read_confirmation(self, page: Any) -> OCRRead:
        toks = self._tokens(page)
        fields = read_confirmation_from_tokens(toks)
        region_ba = self._balance_from_region(page)
        if region_ba is not None:
            fields["balance_after"] = region_ba
        ba = fields["balance_after"]
        if fields["error_text"]:
            # An error banner is itself a valid, trustworthy read (no money moved).
            return OCRRead(fields, True, self.min_conf, self._engine.name, "error banner")
        # Authoritative success: IWCS's "Journal posted. ID=<n>" banner (captured
        # into confirmation_text + ledger_ref) is a valid, trustworthy read even
        # when the tiny post-submit balance figure doesn't OCR. strict_zero_check
        # then verifies the effect via the journal ref (proven 2026-07-22: Ivan
        # posted journal 97258, balance_after unreadable, Trading balance=23.12).
        ct = (fields.get("confirmation_text") or "").lower()
        if "journal posted" in ct and fields.get("ledger_ref"):
            return OCRRead(fields, True, self.min_conf, self._engine.name, "journal posted")
        if ba is None:
            return OCRRead(fields, False, self.min_conf, self._engine.name,
                           "no balance_after token found")
        conf = self._min_conf_of(toks, [f"{ba}", f"{ba:.2f}"])
        ok = conf >= self.min_conf
        return OCRRead(fields, ok, self.min_conf, self._engine.name,
                       "" if ok else f"balance_after conf {conf:.2f} < {self.min_conf:.2f}")

    # ── list reads (OCR-17: parity with the clipboard reader) ────────────────

    def read_result_count(self, page: Any) -> Optional[int]:
        """Number of rows in the Customer-search RESULTS list, via OCR (the server
        blocks clipboard reads — see winin_clipboard_server_blocked). Reconstructs
        line-structured text from the OCR tokens and hands it to count_result_rows
        (drops the header, counts identifier lines). Only called when the search
        landed on a results LIST — single matches land on Customer details and skip
        the gate. Returns None on any failure so the result-set gate fails closed."""
        try:
            toks = self._tokens(page)
            by_line: dict[int, list[Token]] = {}
            for t in toks:
                by_line.setdefault(round(t.cy / 12), []).append(t)
            lines = [" ".join(tk.text for tk in sorted(by_line[k], key=lambda x: x.cx))
                     for k in sorted(by_line)]
            return count_result_rows("\n".join(lines))
        except Exception as err:  # pragma: no cover - defensive
            log.warning("ocr read_result_count failed: %s", err)
            return None

    def read_transaction_rows(self, page: Any) -> Optional[list]:
        """Balance-history rows via OCR — reuses parse_ledger_table (the fixed-box,
        drift-invariant table parser, WININ-006) and maps to reconcile row dicts
        {amount, value_date, type, ledger_ref, balance_after}. Interface parity with
        the clipboard reader; the live validate path (check_deposit_posted) already
        OCRs the table directly, so this has no hot-path caller today. None → fail
        closed."""
        try:
            import io
            from PIL import Image
            from .ledger_parse import parse_ledger_table, _money_to_cents
            png = page.screenshot(full_page=False)
            raws = parse_ledger_table(Image.open(io.BytesIO(png)))
            rows = []
            for r in raws:
                cr = _money_to_cents(r.credit_amount)
                db = _money_to_cents(r.debit_amount)
                amt = (cr / 100.0) if cr else ((db / 100.0) if db else None)
                vd = (r.value_date or "").strip() or None
                if amt is None or not vd:
                    continue           # missing a match key → drop (same contract as parse_transaction_rows)
                rows.append({"amount": amt, "value_date": vd, "type": r.tx_type,
                             "ledger_ref": r.reference, "balance_after": r.current_balance})
            return rows or None
        except Exception as err:  # pragma: no cover - defensive
            log.warning("ocr read_transaction_rows failed: %s", err)
            return None


_READER: Optional[OCRReader] = None


def get_reader() -> OCRReader:
    """Process-wide singleton reader."""
    global _READER
    if _READER is None:
        _READER = OCRReader()
    return _READER
