"""balance_after must come from the calibrated rectangle, not a full-page scan.

strict_zero_check certifies a post by comparing balance_after - balance_before
against the amount. It is the primary money-safety net, so the number it compares
has to come off the right element.

parse_balance() anchors on the word "Balance" and takes the first money-parseable
token to its right. On the Customer-details banner that is unambiguous. On the
ADJUST-BALANCE page -- the page read_confirmation actually runs against -- it is
not: seven 'balance' labels, plus an account number and a URL nearby. Measured on
the real 1920x1080 frame (2026-07-27, account juanchy10, true balance 0.00 USD):

    parse_balance(full-page tokens)   -> 10.0        <- the ACCOUNT NUMBER
    read_region_cropped(balance rect) -> '0.00 USD'  @0.96
"""
from winin_worker.ocr_read import parse_money


def test_an_account_number_parses_as_money():
    """The concrete hazard: this is where the bogus 10.0 came from."""
    assert parse_money("juanchy10") == 10.0


def test_an_ip_address_parses_as_money():
    """Same class. The IWCS host is on screen in the URL bar of every frame."""
    assert parse_money("10.101.114.34:8080") == 10.1


def test_region_read_overrides_the_page_scan(monkeypatch):
    import winin_worker.ocr_read as O

    reader = O.OCRReader.__new__(O.OCRReader)
    reader.min_conf = 0.0
    reader._engine = type('E', (), {'name': 'stub'})()

    # page scan yields the account-number artefact; the region yields the truth
    monkeypatch.setattr(O, "read_confirmation_from_tokens",
                        lambda _t: {"balance_after": 10.0, "confirmation_text": None,
                                    "ledger_ref": None, "error_text": None})
    monkeypatch.setattr(O.OCRReader, "_tokens", lambda self, page: [])
    monkeypatch.setattr(O.OCRReader, "_balance_from_region", lambda self, page: 0.0)
    monkeypatch.setattr(O.OCRReader, "_min_conf_of", lambda self, t, c: 1.0)

    out = reader.read_confirmation(object())
    assert out.fields["balance_after"] == 0.0, "the region must win over the page scan"


def test_uncalibrated_region_leaves_the_page_scan_alone(monkeypatch):
    """No region -> unchanged behaviour, not a hard failure."""
    import winin_worker.ocr_read as O

    reader = O.OCRReader.__new__(O.OCRReader)
    reader.min_conf = 0.0
    reader._engine = type('E', (), {'name': 'stub'})()
    monkeypatch.setattr(O, "read_confirmation_from_tokens",
                        lambda _t: {"balance_after": 7.5, "confirmation_text": None,
                                    "ledger_ref": None, "error_text": None})
    monkeypatch.setattr(O.OCRReader, "_tokens", lambda self, page: [])
    monkeypatch.setattr(O.OCRReader, "_balance_from_region", lambda self, page: None)
    monkeypatch.setattr(O.OCRReader, "_min_conf_of", lambda self, t, c: 1.0)

    assert reader.read_confirmation(object()).fields["balance_after"] == 7.5
