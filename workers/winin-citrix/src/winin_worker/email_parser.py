"""Extract structured deposit data from accounting emails.

Deterministic regex for the POC. In production this is where an LLM call
handles Spanish/English variations and edge cases the regex won't catch.
The parse() function is a pure function with no I/O.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional


class EmailParseError(ValueError):
    """Raised when required fields cannot be extracted from an email body."""


@dataclass(frozen=True)
class ExtractedDeposit:
    email_id:         str
    customer_name:    str
    phone:            str           # digits only, 7-15 chars
    amount:           float         # USD
    promo_code:       Optional[str]
    is_first_deposit: bool
    raw_message:      str           # the free-text portion of the email
    # Deposit source label, lifted into the canonical IWCS Reason string
    # (D-005) — e.g. "ATH Movil 4/22/2026 821am Dev". Both legacy and real
    # ATH-Móvil shapes resolve to "ATH Movil" today; future Cash App
    # parser branch (G-5 follow-up) will set this to "Cash App". Carries
    # a default so existing callers / fixtures don't have to set it.
    source:           str = "ATH Movil"

    def to_cao_payload(self) -> dict:
        """Shape expected by POST /api/winin/deposits extracted field."""
        return {
            "customerName":    self.customer_name,
            "phone":           self.phone,
            "amount":          self.amount,
            "promoCode":       self.promo_code,
            "isFirstDeposit":  self.is_first_deposit,
            "rawMessage":      self.raw_message,
            "source":          self.source,
        }


# ─── Field-extraction regex (G-5) ────────────────────────────────────────────
#
# Two body shapes have been seen in practice:
#
#   1. Legacy / expected — labels: Nombre, Teléfono, Monto, Mensaje
#   2. Real ATH-Móvil    — labels: Cantidad (not Monto), Desde
#                          (not Nombre); phone is embedded in the
#                          Desde line as "<Name>-(<phone>) te pagó $X"
#
# Both must parse, defensively. The amount and label lines often
# carry a leading "✓" bullet glyph in real emails — the labels are
# matched without anchoring to line-start so the bullet is harmless.
#
# When BOTH a Nombre/Teléfono label AND a Desde line are present, the
# explicit labels win — they were placed there by whoever templated
# the email and are more authoritative than the embedded summary.

_NAME_LABEL_RE   = re.compile(r"Nombre:\s*(.+)", re.IGNORECASE)
_PHONE_LABEL_RE  = re.compile(r"Tel[eé]fono:\s*([\d\-\s\.\(\)]+)", re.IGNORECASE)

# ATH-Móvil "Desde:" line — the canonical real-format shape.
# Captures: 1=name, 2=area-code digits, 3=remainder of phone digits.
# Phones in PR are "(XXX) XXX-XXXX" so the parens hold only the area
# code; the rest follows after a space. We anchor the tail on "te pag"
# (the trailing "te pagó $X.XX" wording) so the phone block stops
# cleanly without eating the amount.
_DESDE_RE = re.compile(
    r"Desde:\s*([^\n\-]+?)-\((\d+)\)\s*([\d\-\s]+?)\s+te\s+pag",
    re.IGNORECASE,
)

_AMOUNT_RE = re.compile(
    r"(?:Monto|Cantidad):\s*\$?\s*([\d,]+(?:\.\d{1,2})?)",
    re.IGNORECASE,
)

_MSG_RE    = re.compile(r"Mensaje:\s*(.+)", re.IGNORECASE | re.DOTALL)
_FIRST_RE  = re.compile(
    r"\b(PRIMER\s+DEPOSITO|PRIMERA\s+DEPOSITO|PRIMER|PRIMERA|"
    r"FIRST[\-_ ]?DEPOSIT|FIRST\s+DEP(?:OSIT)?)\b",
    re.IGNORECASE,
)
_PROMO_RE  = re.compile(
    r"\b(FTDM\d+|WELCOME\d+|MATCH\d+|BONUS\d+|FIRST\d+)\b",
    re.IGNORECASE,
)


def parse(email: dict) -> ExtractedDeposit:
    """
    Extract a structured deposit from an email dict with keys:
        id, body, (optionally) from, subject, receivedAt

    Raises EmailParseError if required fields (id, name, phone, amount) cannot
    be extracted. Email parser failures must not silently drop emails — a
    failed parse is surfaced so an operator can inspect the offending email.
    """
    if not isinstance(email, dict):
        raise EmailParseError("email must be a dict")
    email_id = str(email.get("id", "")).strip()
    if not email_id:
        raise EmailParseError("email.id is required")
    body = email.get("body")
    if not isinstance(body, str) or not body.strip():
        raise EmailParseError(f"email.body must be a non-empty string (email id={email_id})")

    # Name + phone: prefer explicit Nombre/Teléfono labels (legacy/expected
    # shape). Fall back to the ATH-Móvil "Desde:" line which embeds both
    # name and phone as "<Name>-(<phone>) te pagó $X.XX" (G-5).
    name: str | None = None
    phone_digits: str | None = None

    name_label_m = _NAME_LABEL_RE.search(body)
    if name_label_m:
        # The Nombre: label captures up to end-of-line; strip embedded
        # phone fragments that may appear on the same line.
        candidate = name_label_m.group(1).strip()
        # If "Nombre" line accidentally captured something with a "-(" phone
        # suffix, lop it off — keep just the human-readable name.
        candidate = re.split(r"-\(", candidate, maxsplit=1)[0].strip()
        if candidate:
            name = candidate

    phone_label_m = _PHONE_LABEL_RE.search(body)
    if phone_label_m:
        phone_digits = re.sub(r"\D", "", phone_label_m.group(1))

    if not name or not phone_digits:
        # Real ATH-Móvil shape: parse the Desde line.
        desde_m = _DESDE_RE.search(body)
        if desde_m:
            if not name:
                name = desde_m.group(1).strip()
            if not phone_digits:
                # Group 2 = area code digits inside parens; group 3 = trailing
                # digits/hyphens/spaces. Combine and digits-only.
                phone_digits = re.sub(r"\D", "", desde_m.group(2) + desde_m.group(3))

    if not name:
        raise EmailParseError(f"could not extract customer name from email {email_id}")
    if not phone_digits:
        raise EmailParseError(f"could not extract phone number from email {email_id}")
    if not (7 <= len(phone_digits) <= 15):
        raise EmailParseError(
            f"phone number in email {email_id} has {len(phone_digits)} digits, must be 7-15"
        )

    amount_m = _AMOUNT_RE.search(body)
    if not amount_m:
        raise EmailParseError(f"could not extract deposit amount from email {email_id}")
    amount_raw = amount_m.group(1).replace(",", "")
    try:
        amount = float(amount_raw)
    except ValueError as err:
        raise EmailParseError(
            f"amount in email {email_id} is not numeric: {amount_raw!r}"
        ) from err
    if amount <= 0:
        raise EmailParseError(f"amount in email {email_id} must be positive, got {amount}")

    msg_m = _MSG_RE.search(body)
    raw_message = msg_m.group(1).strip() if msg_m else ""
    is_first = bool(_FIRST_RE.search(raw_message) or _FIRST_RE.search(body))
    promo_m = _PROMO_RE.search(raw_message) or _PROMO_RE.search(body)

    return ExtractedDeposit(
        email_id         = email_id,
        customer_name    = name,
        phone            = phone_digits,
        amount           = amount,
        promo_code       = promo_m.group(1).upper() if promo_m else None,
        is_first_deposit = is_first,
        raw_message      = raw_message,
    )
