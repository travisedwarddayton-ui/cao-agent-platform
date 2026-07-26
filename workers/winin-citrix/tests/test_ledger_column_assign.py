"""Content-anchored, drift-invariant column assignment (WININ-006 P4.3).

Fixed x-bands returned 0 rows on the real balhist_results.png because every token
landed a column off (non-uniform horizontal drift vs the juan_final.png the bands
were calibrated for). These tests pin the drift-invariant assignment with no OCR:
tokens are hand-built dicts, so they run anywhere and stay fast.

Token x-positions below are the REAL positions measured from balhist_results.png.
"""
from winin_worker.ledger_parse import (
    assign_row_columns,
    verify_running_balance,
    RawLedgerRow,
)
from winin_worker.iwcs_ledger_store import RECON_CLEAN, RECON_UNVERIFIABLE


def T(text, x):
    return {"text": text, "x": x, "w": 40, "conf": 0.95}


# The real (drifted) Stake row that fixed bands mis-binned into 0 fields.
DRIFTED_STAKE = [
    T("1282845", 132), T("07/21/2026", 210), T("Stake", 306), T("TR-360772", 395),
    T("422", 514), T("Slip", 672), T("USD", 992),
    T("5.00", 1160), T("0.00", 1322), T("0.00", 1498), T("0.00", 1710), T("0.00", 1884),
]


def test_drifted_stake_row_assigns_correctly():
    v = assign_row_columns(DRIFTED_STAKE)
    assert v["transaction_id"] == "1282845"
    assert v["value_date"] == "07/21/2026"
    assert v["tx_type"] == "Stake"
    assert v["reference"] == "TR-360772"
    assert v["ccy"] == "USD"
    # money right-anchored: leftmost N.NN → debit, rest → credit/balances
    assert v["debit_amount"] == "5.00"
    assert v["credit_amount"] == "0.00"
    assert v["current_balance"] == "0.00"
    assert v["trading_balance"] == "0.00"


def test_return_row_puts_amount_in_credit():
    toks = [
        T("1282764", 130), T("07/21/2026", 208), T("Return", 305), T("TI-385634", 393),
        T("419/420", 510), T("USD", 990),
        T("0.00", 1160), T("9.17", 1322), T("24.17", 1498), T("24.17", 1710), T("24.17", 1884),
    ]
    v = assign_row_columns(toks)
    assert v["tx_type"] == "Return"
    assert v["debit_amount"] == "0.00"
    assert v["credit_amount"] == "9.17"
    assert v["current_balance"] == "24.17"


def test_assignment_is_drift_invariant():
    # Shift every x by +400px (a different capture origin) → identical assignment.
    shifted = [T(t["text"], t["x"] + 400) for t in DRIFTED_STAKE]
    assert assign_row_columns(shifted) == assign_row_columns(DRIFTED_STAKE)


def test_money_right_anchors_when_fewer_than_five():
    # Only 3 money tokens present → they fill the RIGHT (balance) fields, never
    # shoving a balance into debit/credit.
    toks = [T("1282845", 130), T("07/21/2026", 208), T("USD", 990),
            T("10.00", 1498), T("10.00", 1710), T("10.00", 1884)]
    v = assign_row_columns(toks)
    assert v["current_balance"] == "10.00"
    assert v["withdrawal_balance"] == "10.00"
    assert v["trading_balance"] == "10.00"
    assert v["debit_amount"] is None and v["credit_amount"] is None


def test_no_transaction_id_or_date_is_tolerated():
    v = assign_row_columns([T("USD", 990), T("5.00", 1884)])
    assert v["transaction_id"] is None
    assert v["value_date"] is None
    assert v["trading_balance"] == "5.00"


def test_drifted_rows_reconcile_clean_end_to_end():
    # Two real consecutive rows (oldest-first): a $10 return then a $10 stake.
    r_old = assign_row_columns([
        T("1", 130), T("07/21/2026", 208), T("Return", 305), T("USD", 990),
        T("0.00", 1160), T("10.00", 1322), T("10.00", 1498), T("10.00", 1710), T("10.00", 1884)])
    r_new = assign_row_columns([
        T("2", 130), T("07/21/2026", 208), T("Stake", 305), T("USD", 990),
        T("10.00", 1160), T("0.00", 1322), T("0.00", 1498), T("0.00", 1710), T("0.00", 1884)])
    def raw(v):
        return RawLedgerRow(**{f: v.get(f) for f in RawLedgerRow.__dataclass_fields__})
    verdicts = verify_running_balance([raw(r_old), raw(r_new)])
    assert verdicts[0] == RECON_UNVERIFIABLE          # first row, no predecessor
    assert verdicts[1] == RECON_CLEAN                 # 10.00 - 10.00 = 0.00 ✓


# ─── created_by_user: header-anchored split from Description ──────────────────

def test_created_by_user_split_from_description_by_header_anchor():
    """A deposit (Account top-up) row: the ATH note is the Description; the poster's
    username is the ADJACENT 'Created by user' column. Content alone can't split two
    free-text columns — the 'Created by user' header x does it."""
    from winin_worker.ledger_parse import _header_x_positions
    header = [T("Transaction", 60), T("Value", 155), T("Tx", 232), T("Reference", 338),
              T("Ext.", 428), T("Description", 660), T("Created", 840), T("Ccy", 980),
              T("Debit", 1265), T("Credit", 1385)]
    hx = _header_x_positions(header)
    assert hx.get("created_by_user") == 840 and hx.get("ccy") == 980
    row = [
        T("1295706", 130), T("07/26/2026", 208), T("Account", 305), T("JO-97501", 393),
        T("5:05am", 665), T("suso", 730), T("j.santana", 850),   # note words | username
        T("USD", 985), T("0.00", 1265), T("20.00", 1385),
        T("20.19", 1500), T("20.19", 1710), T("20.19", 1884),
    ]
    v = assign_row_columns(row, header_x=hx)
    assert v["created_by_user"] == "j.santana"            # the poster, cleanly split out
    assert "j.santana" not in (v["description"] or "")    # no longer lumped into desc
    assert v["description"] == "5:05am suso"
    assert v["credit_amount"] == "20.00"                  # money anchoring unaffected


def test_no_header_lumps_poster_into_description_unchanged():
    """Without a header anchor, behavior is exactly as before — created_by_user None,
    poster stays in description — so nothing regresses when the header isn't read."""
    row = [T("1295706", 130), T("07/26/2026", 208), T("Account", 305),
           T("5:05am", 665), T("j.santana", 850), T("USD", 985),
           T("0.00", 1265), T("20.00", 1385), T("20.19", 1884)]
    v = assign_row_columns(row)                            # no header_x
    assert v["created_by_user"] is None
    assert "j.santana" in (v["description"] or "")


# ─── Part B: OCR digit-confusion recovery + confidence floor (P4.1) ──────────

import pytest
from winin_worker.ledger_parse import _normalize_money, _min_ocr_conf


@pytest.mark.parametrize("raw,expected", [
    ("5.00", "5.00"),          # already valid
    ("S.00", "5.00"),          # S→5
    ("1O.00", "10.00"),        # O→0
    ("l5.00", "15.00"),        # l→1
    ("24.l7", "24.17"),        # l→1 in the cents
    ("B.00", "8.00"),          # B→8
    ("Slip", None),            # a real word is never coerced into money
    ("07/21/2026", None),      # a date is not money
    ("TR-360772", None),       # a reference is not money
    ("", None),
])
def test_normalize_money(raw, expected):
    assert _normalize_money(raw) == expected


def test_garbled_money_row_reconciles_after_normalization():
    # A capture where the money OCR'd with letter-for-digit noise. Before Part B
    # these tokens weren't recognized as money → arithmetic failed → quarantined.
    r_old = assign_row_columns([
        T("1", 130), T("07/21/2026", 208), T("Return", 305), T("USD", 990),
        T("O.00", 1160), T("lO.00", 1322), T("1O.00", 1498), T("10.00", 1710), T("10.00", 1884)])
    r_new = assign_row_columns([
        T("2", 130), T("07/21/2026", 208), T("Stake", 305), T("USD", 990),
        T("1O.00", 1160), T("O.00", 1322), T("O.00", 1498), T("0.00", 1710), T("0.00", 1884)])
    assert r_old["credit_amount"] == "10.00"     # "lO.00" rescued
    assert r_new["debit_amount"] == "10.00"      # "1O.00" rescued
    def raw(v):
        return RawLedgerRow(**{f: v.get(f) for f in RawLedgerRow.__dataclass_fields__})
    verdicts = verify_running_balance([raw(r_old), raw(r_new)])
    assert verdicts[1] == RECON_CLEAN            # 10.00 - 10.00 = 0.00 ✓ (recovered)


def test_min_ocr_conf_env(monkeypatch):
    monkeypatch.delenv("WININ_OCR_MIN_CONF", raising=False)
    assert _min_ocr_conf() == 0.0                # default: keep everything
    monkeypatch.setenv("WININ_OCR_MIN_CONF", "0.8")
    assert _min_ocr_conf() == 0.8
    monkeypatch.setenv("WININ_OCR_MIN_CONF", "garbage")
    assert _min_ocr_conf() == 0.0                # bad value → safe default
