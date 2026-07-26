"""Unit tests for the RPA (OCR) read-backend parsers.

These exercise the PURE token→field extraction (no OCR engine, no live IWCS),
which is where the correctness risk lives. Token layouts below mirror the IWCS
screens described in Carlos's 2026-04-22 walkthrough.
"""

from __future__ import annotations

from winin_worker.ocr_read import (
    Token,
    parse_money,
    parse_balance,
    extract_ledger_ref,
    classify_page,
    submit_button_label,
    read_form_state_from_tokens,
    read_confirmation_from_tokens,
    ADJUST_SUBMIT_LABEL,
    classify_name_read,
)


def test_classify_name_read():
    """Region-miss vs genuine name — the gate uses this to avoid mislabelling a
    garbled read as a wrong-customer mismatch."""
    assert classify_name_read("Abdiel Navarro") == "ok"
    assert classify_name_read("  Navarro  ") == "ok"
    assert classify_name_read(None) == "empty"
    assert classify_name_read("   ") == "empty"
    assert classify_name_read("999888777") == "garbled"   # account number bled in
    assert classify_name_read("!@# —") == "garbled"       # symbols only
    assert classify_name_read("A 9 - .") == "garbled"     # mostly non-alpha


def _t(text, x, y, w=40, h=18, conf=0.97):
    return Token(text=text, x=x, y=y, w=w, h=h, conf=conf)


# ── parse_money ──────────────────────────────────────────────────────────────

def test_parse_money_variants():
    assert parse_money("0") == 0.0
    assert parse_money("5.00") == 5.0
    assert parse_money("$5.00") == 5.0
    assert parse_money("123.45") == 123.45
    assert parse_money("1,234.56") == 1234.56
    assert parse_money("$ 1,000.00") == 1000.0
    assert parse_money("-12.00") == -12.0
    assert parse_money("no digits here") is None


# ── balance (banner) ─────────────────────────────────────────────────────────

def test_parse_balance_reads_number_right_of_label():
    toks = [
        _t("Customer:", 100, 40),
        _t("John", 220, 40), _t("Doe", 270, 40),
        _t("Trading", 100, 80), _t("balance", 165, 80), _t("$1,234.56", 260, 80),
    ]
    assert parse_balance(toks) == 1234.56


def test_parse_balance_zero():
    toks = [_t("Balance", 100, 80), _t("0", 220, 80, w=12)]
    assert parse_balance(toks) == 0.0


def test_parse_balance_none_when_no_anchor():
    toks = [_t("Customer", 100, 40), _t("$99.00", 260, 40)]
    assert parse_balance(toks) is None


# ── ledger ref ───────────────────────────────────────────────────────────────

def test_extract_ledger_ref_prefers_JO():
    toks = [_t("Reference", 100, 200), _t("JO-86021", 220, 200), _t("1094693", 400, 200)]
    assert extract_ledger_ref(toks) == "JO-86021"


def test_extract_ledger_ref_falls_back_to_numeric_id():
    toks = [_t("Transaction", 100, 200), _t("ID", 190, 200), _t("1094693", 260, 200)]
    assert extract_ledger_ref(toks) == "1094693"


def test_extract_ledger_ref_journal_posted_id():
    """The REAL post-submit banner from the walkthrough video (frame f_01242):
    'Journal posted. ID=81671'. The id is 5 digits — below the old \\d{6,} floor —
    so it must be captured by the label-anchored 'Journal posted. ID=' pattern."""
    toks = [_t("Journal", 100, 200), _t("posted.", 170, 200), _t("ID=81671", 250, 200)]
    assert extract_ledger_ref(toks) == "81671"


def test_extract_ledger_ref_ignores_bare_short_number():
    """A bare short number with no ledger label is NOT a journal ref — better to
    return None (→ reconcile backfill) than a phone/account number."""
    toks = [_t("Phone:", 100, 200), _t("78734", 170, 200)]
    assert extract_ledger_ref(toks) is None


def test_extract_ledger_ref_none():
    toks = [_t("nothing", 100, 200), _t("here", 160, 200)]
    assert extract_ledger_ref(toks) is None


# ── page discriminator ───────────────────────────────────────────────────────

def test_classify_page_adjust_balance():
    toks = [_t("Adjust", 100, 30), _t("Balance", 160, 30)]
    assert classify_page(toks) == "Adjust Balance"


def test_classify_page_transactions_search_not_adjust():
    toks = [_t("Transactions", 100, 30), _t("search", 210, 30)]
    assert classify_page(toks) == "Transactions search"


def test_submit_button_label():
    assert submit_button_label([_t("Adjust", 500, 600), _t("account", 560, 600)]) == ADJUST_SUBMIT_LABEL
    assert submit_button_label([_t("Search", 500, 600)]) == "Search"
    assert submit_button_label([_t("Cancel", 500, 600)]) is None


# ── form-state (verify_form_visible replacement) ─────────────────────────────

def _adjust_balance_form_tokens():
    return [
        _t("Adjust", 100, 30), _t("Balance", 160, 30),                 # page title
        _t("Transaction", 100, 90), _t("class", 200, 90),
        _t("Financial", 320, 90), _t("adjustment", 400, 90),           # tx class value
        _t("Transaction", 100, 130), _t("type", 200, 130),
        _t("MFCM", 320, 130), _t("Top", 380, 130), _t("up", 420, 130),
        _t("of", 445, 130), _t("credit", 480, 130), _t("account", 540, 130),
        _t("-", 600, 130), _t("manual", 620, 130),                     # tx type value
        _t("Amount", 100, 170), _t("to", 165, 170), _t("be", 195, 170),
        _t("credited", 235, 170),                                      # amount label
        _t("Adjust", 500, 600), _t("account", 560, 600),              # submit button
    ]


def test_read_form_state_recognises_adjust_balance():
    out = read_form_state_from_tokens(_adjust_balance_form_tokens())
    assert out["form_visible"] is True
    assert out["page_title"] == "Adjust Balance"
    assert out["submit_button_label"] == ADJUST_SUBMIT_LABEL
    assert out["transaction_class_value"] == "Financial adjustment"
    assert out["transaction_type_value"] == "MFCM: Top up of credit account - manual"


def test_read_form_state_reads_typed_amount_value():
    """Pre-click amount verify: read back the money token typed into the
    'Amount to be credited' input (immediately right of the label, same row)."""
    toks = _adjust_balance_form_tokens() + [_t("500.00", 320, 170)]
    out = read_form_state_from_tokens(toks)
    assert out["amount_value"] == 500.00


def test_read_form_state_amount_value_none_when_field_blank():
    """Blank amount input → no money token near the label → amount_value is None.
    type_amount treats None as unreadable and fails closed — never as a match."""
    out = read_form_state_from_tokens(_adjust_balance_form_tokens())
    assert out["amount_value"] is None


def test_read_form_state_reads_live_trading_balance():
    """Pre-click grounding reads IWCS's live 'Trading balance' from the on-form
    panel — and must pick it out of the adjacent Current/Withdrawal rows, whose
    values can differ."""
    toks = _adjust_balance_form_tokens() + [
        _t("Current", 700, 322),   _t("balance:", 772, 322), _t("9.99", 862, 322), _t("USD", 905, 322),
        _t("Trading", 700, 340),   _t("balance:", 772, 340), _t("8.28", 862, 340), _t("USD", 905, 340),
        _t("Withdrawal", 690, 358), _t("balance:", 772, 358), _t("8.28", 862, 358), _t("USD", 905, 358),
    ]
    out = read_form_state_from_tokens(toks)
    assert out["trading_balance"] == 8.28


def test_read_form_state_trading_balance_none_when_absent():
    """No balance panel on screen → trading_balance is None → ground_on_live_state
    fails closed rather than clicking Save ungrounded."""
    out = read_form_state_from_tokens(_adjust_balance_form_tokens())
    assert out["trading_balance"] is None


def test_read_form_state_rejects_lookalike_transactions_search():
    # Same dropdown labels, but title is 'Transactions search', button 'Search',
    # no Amount field → must NOT be marked form_visible.
    toks = [
        _t("Transactions", 100, 30), _t("search", 210, 30),
        _t("Transaction", 100, 90), _t("class", 200, 90),
        _t("Search", 500, 600),
    ]
    out = read_form_state_from_tokens(toks)
    assert out["form_visible"] is False
    assert out["page_title"] == "Transactions search"
    assert out["submit_button_label"] == "Search"


# ── confirmation (read_confirmation replacement) ─────────────────────────────

def test_read_confirmation_success():
    toks = [
        _t("Deposit", 100, 40), _t("posted", 175, 40), _t("successfully", 250, 40),
        _t("Trading", 100, 90), _t("balance", 165, 90), _t("$1,239.56", 260, 90),
        _t("Reference", 100, 130), _t("JO-86022", 220, 130),
    ]
    out = read_confirmation_from_tokens(toks)
    assert out["balance_after"] == 1239.56
    assert out["ledger_ref"] == "JO-86022"
    assert "posted" in (out["confirmation_text"] or "").lower()
    assert out["error_text"] is None


def test_read_confirmation_error_banner():
    toks = [
        _t("Transaction", 100, 40), _t("rejected:", 210, 40),
        _t("insufficient", 320, 40), _t("privileges", 430, 40),
    ]
    out = read_confirmation_from_tokens(toks)
    assert out["error_text"] is not None
    assert "rejected" in out["error_text"].lower()
