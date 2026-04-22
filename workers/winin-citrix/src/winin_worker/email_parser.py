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

    def to_cao_payload(self) -> dict:
        """Shape expected by POST /api/winin/deposits extracted field."""
        return {
            "customerName":    self.customer_name,
            "phone":           self.phone,
            "amount":          self.amount,
            "promoCode":       self.promo_code,
            "isFirstDeposit":  self.is_first_deposit,
            "rawMessage":      self.raw_message,
        }


_NAME_RE   = re.compile(r"Nombre:\s*(.+)", re.IGNORECASE)
_PHONE_RE  = re.compile(r"Tel[eé]fono:\s*([\d\-\s\.\(\)]+)", re.IGNORECASE)
_AMOUNT_RE = re.compile(r"Monto:\s*\$?\s*([\d,]+(?:\.\d{1,2})?)", re.IGNORECASE)
_MSG_RE    = re.compile(r"Mensaje:\s*(.+)", re.IGNORECASE | re.DOTALL)
_FIRST_RE  = re.compile(r"\b(PRIMER|PRIMERA|FIRST[\-_ ]?DEPOSIT|FIRST\s+DEP(?:OSIT)?)\b", re.IGNORECASE)
_PROMO_RE  = re.compile(r"\b(WELCOME\d+|MATCH\d+|BONUS\d+|FIRST\d+)\b", re.IGNORECASE)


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

    name_m = _NAME_RE.search(body)
    if not name_m:
        raise EmailParseError(f"could not extract customer name from email {email_id}")
    name = name_m.group(1).strip()
    if not name:
        raise EmailParseError(f"customer name is blank in email {email_id}")

    phone_m = _PHONE_RE.search(body)
    if not phone_m:
        raise EmailParseError(f"could not extract phone number from email {email_id}")
    phone_digits = re.sub(r"\D", "", phone_m.group(1))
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
