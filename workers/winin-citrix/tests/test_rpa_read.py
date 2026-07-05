"""Tests for the deterministic RPA clipboard read-backend (rpa_read.py).

Two layers, both engine-free:
  1. Pure text parsers (parse_balance_text, classify_title_text, …).
  2. RPAClipboardReader driven with INJECTED copy functions — exercises the
     read boundaries (balance / form / confirmation) and the fail-closed
     contract without xdotool, xclip, or a live IWCS session.
"""

from __future__ import annotations

import pytest

from winin_worker import rpa_read as R
from winin_worker.rpa_read import (
    RPAClipboardReader,
    classify_submit_text,
    classify_title_text,
    extract_error_text,
    extract_ledger_ref_text,
    match_canonical,
    parse_balance_text,
)


# ─── pure parsers ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("text,expected", [
    ("1,234.56", 1234.56),
    ("$5.00", 5.0),
    ("0", 0.0),
    ("  123.45  ", 123.45),
    ("", None),
    (None, None),
    ("no digits here", None),
])
def test_parse_balance_text(text, expected):
    assert parse_balance_text(text) == expected


def test_classify_title_exact_and_fuzzy():
    assert classify_title_text("Adjust Balance") == "Adjust Balance"
    assert classify_title_text("  adjust balance  ") == "Adjust Balance"
    # one-char slip tolerated by fuzzy match
    assert classify_title_text("Adiust Balance") == "Adjust Balance"
    assert classify_title_text("Transactions search") == "Transactions search"


def test_classify_title_rejects_unknown():
    assert classify_title_text("Some Other Page") is None
    assert classify_title_text("") is None
    assert classify_title_text(None) is None


def test_classify_title_discriminates_lookalikes():
    # Balance history and Transactions search must NOT be read as Adjust Balance.
    assert classify_title_text("Balance history") == "Balance history"
    assert classify_title_text("Transactions search") == "Transactions search"


def test_classify_submit():
    assert classify_submit_text("Adjust account") == "Adjust account"
    assert classify_submit_text("Search") == "Search"
    assert classify_submit_text("Cancel") is None


def test_match_canonical():
    assert match_canonical("Financial adjustment", R.TRANSACTION_CLASS) == R.TRANSACTION_CLASS
    assert match_canonical("MFCM Top up of credit account - manual", R.TRANSACTION_TYPE) == R.TRANSACTION_TYPE
    # non-match yields None → ensure_dropdowns refuses (never coerced)
    assert match_canonical("Withdrawal", R.TRANSACTION_CLASS) is None
    assert match_canonical("", R.TRANSACTION_CLASS) is None


def test_read_voucher_form_and_confirmation():
    """The voucher leg reads its OWN form/confirmation shape (regression: it used
    to call read_form_state and get deposit fields → everything None → fail closed)."""
    from winin_worker.rpa_read import RPAClipboardReader, extract_voucher_ref_text

    HDR = (10, 140, 160, 160)
    SAVE = (338, 568, 370, 582)
    VTYPE = (339, 380, 700, 400)
    VREF = (300, 600, 500, 620)
    canned = {
        HDR: "Manage vouchers", SAVE: "Save",
        VTYPE: "First Time Deposit Match 2026 (FTDM 2026)",
        VREF: "Voucher created. V-55012",
    }
    reader = RPAClipboardReader(
        regions={"voucher_header_region": HDR, "voucher_save_button_region": SAVE,
                 "voucher_type_value_region": VTYPE, "voucher_ref_region": VREF},
        copy_region_fn=lambda d, rect: canned.get(tuple(rect)),
        copy_field_fn=lambda d, p: "",
    )
    vf = reader.read_voucher_form(None)
    assert vf.ok
    assert vf.fields["header"] == "Manage vouchers"
    assert vf.fields["save_button_present"] is True
    assert vf.fields["voucher_type_value"] == "First Time Deposit Match 2026 (FTDM 2026)"
    vc = reader.read_voucher_confirmation(None)
    assert vc.ok and vc.fields["voucher_ref"] == "V-55012"
    # uncalibrated → fail closed
    empty = RPAClipboardReader(regions={}, copy_region_fn=lambda d, r: None, copy_field_fn=lambda d, p: "")
    assert empty.read_voucher_form(None).ok is False
    # parser: labelled ref only, never a bare number
    assert extract_voucher_ref_text("issued V-900") == "V-900"
    assert extract_voucher_ref_text("no ref 12345") is None


def test_extract_ledger_ref():
    assert extract_ledger_ref_text("JO-86021") == "JO-86021"
    assert extract_ledger_ref_text("ref: jo-85957 posted") == "JO-85957"
    assert extract_ledger_ref_text("Transaction ID 1094693") == "1094693"
    assert extract_ledger_ref_text("nothing") is None
    # REAL live banner (video frame f_01242) — 5-digit id, label-anchored:
    assert extract_ledger_ref_text("Journal posted. ID=81671") == "81671"
    assert extract_ledger_ref_text("journal posted  id = 900") == "900"
    # a tight confirmation-region read that grabbed only the labelled id:
    assert extract_ledger_ref_text("ID=81671") == "81671"
    # JO- still wins when both present:
    assert extract_ledger_ref_text("JO-86021 Journal posted. ID=81671") == "JO-86021"


def test_extract_ledger_ref_never_returns_a_wrong_number():
    """A bare number with NO ledger label must yield None (→ reconcile backfill),
    never an account/phone/footer number. Regression for garbled OCR frame
    f_01371 ('Journa! posted. 1D=81671 ... 94000806'), which previously grabbed
    the wrong '94000806' via a bare-digit fallback."""
    assert extract_ledger_ref_text("Phone 7873476976 balance 130.75") is None
    assert extract_ledger_ref_text("Journa! posted. 1D=81671  94000806") is None
    # the label-adjacent numeric fallback (space separator) still works:
    assert extract_ledger_ref_text("Transaction ID 1094693") == "1094693"


def test_extract_error_text():
    assert extract_error_text("  Deposit rejected: limit exceeded ") == "Deposit rejected: limit exceeded"
    assert extract_error_text("") is None


# ─── reader with injected copy functions ─────────────────────────────────────


def _reader(regions, clip_map):
    """Build a reader whose region-copy returns canned clipboard text keyed by
    the calibrated rect. clip_map maps rect-tuple → text (None = copy missed)."""
    def copy_region(display, rect):
        return clip_map.get(rect)

    def copy_field(display, point):
        return clip_map.get(point, "")

    return RPAClipboardReader(
        regions=regions, display=":test",
        copy_region_fn=copy_region, copy_field_fn=copy_field,
    )


BAL_RECT = (100, 50, 200, 70)
NAME_RECT = (100, 30, 300, 48)
TITLE_RECT = (60, 120, 260, 150)
SUBMIT_RECT = (400, 600, 520, 630)
BA_RECT = (100, 50, 200, 70)
LEDGER_RECT = (600, 400, 780, 420)
ERR_RECT = (60, 90, 900, 120)


def test_read_balance_happy():
    r = _reader(
        {"balance_region": BAL_RECT, "customer_name_region": NAME_RECT},
        {BAL_RECT: "$1,234.56", NAME_RECT: "Carlos Devarona"},
    )
    out = r.read_balance(page=None)
    assert out.ok is True
    assert out.fields["balance"] == 1234.56
    assert out.fields["customer_name"] == "Carlos Devarona"
    assert out.engine == "rpa_clipboard"


def test_read_balance_zero_is_valid():
    r = _reader({"balance_region": BAL_RECT}, {BAL_RECT: "0"})
    out = r.read_balance(page=None)
    assert out.ok is True
    assert out.fields["balance"] == 0.0


def test_read_balance_uncalibrated_fails_closed():
    r = _reader({}, {})
    out = r.read_balance(page=None)
    assert out.ok is False
    assert "not calibrated" in out.reason
    assert out.fields["balance"] is None


def test_read_balance_copy_missed_fails_closed():
    # region calibrated but the copy returned None (nothing selected / no sync)
    r = _reader({"balance_region": BAL_RECT}, {BAL_RECT: None})
    out = r.read_balance(page=None)
    assert out.ok is False
    assert out.fields["balance"] is None


def test_read_form_visible_happy():
    r = _reader(
        {
            "page_title_region": TITLE_RECT,
            "submit_button_region": SUBMIT_RECT,
        },
        {TITLE_RECT: "Adjust Balance", SUBMIT_RECT: "Adjust account"},
    )
    out = r.read_form_state(page=None)
    assert out.ok is True
    assert out.fields["form_visible"] is True
    assert out.fields["page_title"] == "Adjust Balance"
    assert out.fields["submit_button_label"] == "Adjust account"


def test_read_form_rejects_lookalike_search_page():
    # Transactions search shares dropdown labels but must NOT be form_visible.
    r = _reader(
        {"page_title_region": TITLE_RECT, "submit_button_region": SUBMIT_RECT},
        {TITLE_RECT: "Transactions search", SUBMIT_RECT: "Search"},
    )
    out = r.read_form_state(page=None)
    assert out.ok is True                      # we read a valid page title
    assert out.fields["form_visible"] is False  # but it's not the Adjust form
    assert out.fields["page_title"] == "Transactions search"


def test_read_form_uncalibrated_fails_closed():
    r = _reader({}, {})
    out = r.read_form_state(page=None)
    assert out.ok is False
    assert out.fields["form_visible"] is False


def test_read_form_amount_empty_via_field_copy():
    r = _reader(
        {"page_title_region": TITLE_RECT, "amount_input": (700, 300)},
        {TITLE_RECT: "Adjust Balance", (700, 300): ""},
    )
    out = r.read_form_state(page=None)
    assert out.fields["amount_field_empty"] is True


def test_read_form_amount_prefilled():
    r = _reader(
        {"page_title_region": TITLE_RECT, "amount_input": (700, 300)},
        {TITLE_RECT: "Adjust Balance", (700, 300): "50.00"},
    )
    out = r.read_form_state(page=None)
    assert out.fields["amount_field_empty"] is False


def test_read_confirmation_happy():
    r = _reader(
        {"balance_after_region": BA_RECT, "ledger_ref_region": LEDGER_RECT},
        {BA_RECT: "1,284.56", LEDGER_RECT: "JO-86021"},
    )
    out = r.read_confirmation(page=None)
    assert out.ok is True
    assert out.fields["balance_after"] == 1284.56
    assert out.fields["ledger_ref"] == "JO-86021"
    assert out.fields["error_text"] is None


def test_read_confirmation_error_banner_is_trusted():
    r = _reader(
        {"balance_after_region": BA_RECT, "error_region": ERR_RECT},
        {BA_RECT: None, ERR_RECT: "Deposit rejected: account suspended"},
    )
    out = r.read_confirmation(page=None)
    # an error banner is a trustworthy read — no money moved
    assert out.ok is True
    assert out.fields["error_text"] == "Deposit rejected: account suspended"


def test_read_confirmation_no_balance_fails_closed():
    r = _reader({"balance_after_region": BA_RECT}, {BA_RECT: None})
    out = r.read_confirmation(page=None)
    assert out.ok is False
    assert out.fields["balance_after"] is None


def test_available_requires_regions(monkeypatch):
    monkeypatch.setattr(R, "_have", lambda cmd: True)
    assert RPAClipboardReader(regions={"balance_region": BAL_RECT}).available() is True
    assert RPAClipboardReader(regions={}).available() is False


def test_available_requires_tooling(monkeypatch):
    monkeypatch.setattr(R, "_have", lambda cmd: False)
    assert RPAClipboardReader(regions={"balance_region": BAL_RECT}).available() is False
