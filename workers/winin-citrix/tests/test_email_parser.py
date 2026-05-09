"""Tests for the email parser (G-5).

Two formats must parse:
  1. Legacy / expected — body uses labels Nombre, Teléfono, Monto, Mensaje
     (the original assumption baked into the regex).
  2. Real ATH-Móvil — body uses Cantidad (not Monto), Desde (not Nombre),
     and embeds name+phone in a "Christian Rivera-(787) 612-8307" string.
     Frame 018 of the 2026-04-22 walkthrough shows this format.

Until we have a definitive sample of the real body, these fixtures are
the closest approximation to what the visible inbox preview shows. If
production emails differ from these shapes, ADD a fixture rather than
relax the regex — silent acceptance of bad shapes is how G-5 happened
in the first place.
"""
from __future__ import annotations

import pytest

from winin_worker.email_parser import parse, EmailParseError


# ─── Fixture bodies ─────────────────────────────────────────────────────────

LEGACY_FIXTURE = """\
Hola,

Recibiste un pago.

Nombre: Yamil Moreira
Teléfono: (787) 347-6976
Monto: $130.00
Mensaje: Pago de prueba

Saludos.
"""

ATH_MOVIL_FIXTURE = """\
¡Hola The Stadium! Recibiste un pago exitosamente.

✓ Cantidad: $5.38
✓ Desde: Christian Rivera-(787) 612-8307 te pagó $5.38

Mensaje: PRIMER DEPOSITO - código WELCOME50

Gracias por usar ATH Móvil.
"""

ATH_MOVIL_FTDM_FIXTURE = """\
¡Hola The Stadium! Recibiste un pago exitosamente.

✓ Cantidad: $130.00
✓ Desde: Yamil Moreira-(787) 347-6976 te pagó $130.00

Mensaje: PRIMER DEPOSITO FTDM2026 — match hasta $250

Gracias por usar ATH Móvil.
"""


def _email(body: str, *, eid: str = "fixture-1") -> dict:
    return {"id": eid, "body": body, "from": "x@y", "subject": "Recibiste un pago"}


# ─── Legacy format still works (regression guard) ───────────────────────────


def test_parses_legacy_labelled_format() -> None:
    out = parse(_email(LEGACY_FIXTURE))
    assert out.customer_name == "Yamil Moreira"
    assert out.phone         == "7873476976"
    assert out.amount        == 130.00
    assert out.is_first_deposit is False
    assert out.promo_code    is None


# ─── Real ATH-Móvil format must parse — the P0 fix for G-5 ─────────────────


def test_parses_ath_movil_cantidad_label() -> None:
    out = parse(_email(ATH_MOVIL_FIXTURE))
    assert out.amount == 5.38, "Cantidad: $5.38 must extract the amount"


def test_parses_ath_movil_desde_label() -> None:
    """Sender name + phone are embedded in the 'Desde:' line as
    '<Name>-(<phone>) te pagó $X.XX'. Both name and phone must extract."""
    out = parse(_email(ATH_MOVIL_FIXTURE))
    assert out.customer_name == "Christian Rivera"
    assert out.phone         == "7876128307"


def test_parses_ftdm_first_deposit_with_promo_code() -> None:
    """Real FTDM message includes 'PRIMER DEPOSITO' + a promo code."""
    out = parse(_email(ATH_MOVIL_FTDM_FIXTURE))
    assert out.customer_name == "Yamil Moreira"
    assert out.phone         == "7873476976"
    assert out.amount        == 130.00
    assert out.is_first_deposit is True
    assert out.promo_code     == "FTDM2026"


def test_extracts_phone_digits_only() -> None:
    """Phone format in ATH-Móvil emails is '(XXX) XXX-XXXX' — must
    strip parens, dashes, spaces and arrive at 10 digits."""
    out = parse(_email(ATH_MOVIL_FIXTURE))
    assert out.phone.isdigit()
    assert len(out.phone) == 10


# ─── Source label feeds the canonical Reason (D-005) ────────────────────────


def test_legacy_format_resolves_to_ath_movil_source() -> None:
    """The legacy Nombre/Teléfono/Monto shape is still an ATH-Móvil email —
    Carlos's accounting inbox today receives only ATH-Móvil. When Cash App
    parsing lands (G-5 follow-up), that branch will set source='Cash App'."""
    out = parse(_email(LEGACY_FIXTURE))
    assert out.source == "ATH Movil"


def test_real_ath_movil_format_resolves_to_ath_movil_source() -> None:
    out = parse(_email(ATH_MOVIL_FIXTURE))
    assert out.source == "ATH Movil"


def test_to_cao_payload_carries_source_for_default_reason_prefill() -> None:
    """The CAO server prefills the IWCS Reason from extracted.source +
    receivedAt + operator nickname (D-005). The payload must surface
    `source` so the prefill doesn't have to guess."""
    out = parse(_email(ATH_MOVIL_FIXTURE))
    assert out.to_cao_payload()["source"] == "ATH Movil"


# ─── Failure modes — refuse-on-blank ────────────────────────────────────────


def test_refuses_email_with_no_amount() -> None:
    body = "Nombre: Test User\nTeléfono: (787) 555-1234\nMensaje: hello"
    with pytest.raises(EmailParseError, match="amount"):
        parse(_email(body, eid="no-amount"))


def test_refuses_email_with_no_phone() -> None:
    body = "Nombre: Test User\nMonto: $10\nMensaje: hello"
    with pytest.raises(EmailParseError, match="phone"):
        parse(_email(body, eid="no-phone"))


def test_refuses_email_with_no_name() -> None:
    body = "Monto: $10\nTeléfono: (787) 555-1234\nMensaje: hello"
    with pytest.raises(EmailParseError, match="name"):
        parse(_email(body, eid="no-name"))


# ─── Specific shape edge cases observed in inbox ────────────────────────────


def test_handles_unicode_check_mark_in_real_body() -> None:
    """ATH-Móvil emails prefix labelled lines with a ✓ glyph
    (visible in frame 018). The regex must tolerate the leading
    bullet without breaking."""
    body = "✓ Cantidad: $42.50\n✓ Desde: Maria Lopez-(787) 999-1111 te pagó $42.50"
    out = parse(_email(body, eid="checkmark"))
    assert out.amount == 42.50
    assert out.customer_name == "Maria Lopez"
    assert out.phone == "7879991111"


def test_handles_amount_with_thousands_separator() -> None:
    body = "✓ Cantidad: $1,200.00\n✓ Desde: Big Spender-(787) 100-2000 te pagó $1,200.00"
    out = parse(_email(body, eid="big"))
    assert out.amount == 1200.00


def test_amount_without_decimals_treated_as_dollars() -> None:
    body = "✓ Cantidad: $50\n✓ Desde: Ana Vega-(787) 200-3000 te pagó $50"
    out = parse(_email(body, eid="round"))
    assert out.amount == 50.00
