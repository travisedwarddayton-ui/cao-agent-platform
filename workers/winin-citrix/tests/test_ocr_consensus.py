"""OCR consensus cross-check (OCR_Work_Tasks Phase A + B).

Clipboard decides the value; OCR must agree on money reads. These tests inject
fake _rpa_try/_ocr_try so the consensus logic runs with no xdotool/xclip/OCR.
"""
import pytest
from winin_worker import deposit_subgraph as ds
from winin_worker.deposit_subgraph import DepositReadError


# ─── OCR-01: _reads_agree ────────────────────────────────────────────────────

class TestReadsAgree:
    def test_balance_agrees_to_the_cent(self):
        assert ds._reads_agree("balance", {"balance": 47.13}, {"balance": 47.134})[0]

    def test_balance_disagreement_caught(self):
        ok, why = ds._reads_agree("balance", {"balance": 47.13}, {"balance": 47.18})
        assert not ok and "balance mismatch" in why

    def test_confirmation_agrees_on_balance_after(self):
        a = {"balance_after": 40.0, "ledger_ref": "JO-97263", "error_text": None}
        b = {"balance_after": 40.0, "ledger_ref": "J0-97263", "error_text": None}
        assert ds._reads_agree("confirmation", a, b)[0]      # ref differs, balance agrees → OK

    def test_confirmation_stale_balance_caught(self):
        a = {"balance_after": 20.0, "ledger_ref": "X", "error_text": None}  # stale clipboard
        b = {"balance_after": 40.0, "ledger_ref": "X", "error_text": None}  # fresh OCR
        ok, why = ds._reads_agree("confirmation", a, b)
        assert not ok and "balance_after mismatch" in why

    def test_confirmation_error_banner_must_match(self):
        a = {"balance_after": None, "error_text": "declined"}
        b = {"balance_after": None, "error_text": None}
        assert not ds._reads_agree("confirmation", a, b)[0]

    def test_form_agrees_on_title_and_visible(self):
        a = {"page_title": "Adjust Balance", "form_visible": True}
        assert ds._reads_agree("form", a, dict(a))[0]

    def test_form_disagreement_caught(self):
        a = {"page_title": "Adjust Balance", "form_visible": True}
        b = {"page_title": "Search", "form_visible": False}
        assert not ds._reads_agree("form", a, b)[0]


# ─── OCR-03/04/05: _read_consensus decision matrix ───────────────────────────

def _patch(monkeypatch, rpa, ocr):
    monkeypatch.setattr(ds, "_rpa_try", lambda page, kind: rpa)
    monkeypatch.setattr(ds, "_ocr_try", lambda page, kind: ocr)


class TestReadConsensus:
    def test_agree_returns_clipboard_value(self, monkeypatch):
        _patch(monkeypatch, ({"balance": 50.0}, ""), ({"balance": 50.0}, ""))
        assert ds._read_consensus(None, "balance") == {"balance": 50.0}

    def test_disagree_on_money_fails_closed(self, monkeypatch):
        _patch(monkeypatch, ({"balance": 50.0}, ""), ({"balance": 55.0}, ""))
        with pytest.raises(DepositReadError, match="DISAGREE"):
            ds._read_consensus(None, "balance")

    def test_clipboard_fail_never_trusts_ocr_alone(self, monkeypatch):
        _patch(monkeypatch, (None, "nothing copied"), ({"balance": 50.0}, ""))
        with pytest.raises(DepositReadError, match="clipboard read failed"):
            ds._read_consensus(None, "balance")

    def test_ocr_blind_money_fails_closed_by_default(self, monkeypatch):
        monkeypatch.delenv("WININ_READ_OCR_UNAVAILABLE", raising=False)
        _patch(monkeypatch, ({"balance": 50.0}, ""), (None, "no engine"))
        with pytest.raises(DepositReadError, match="could not confirm"):
            ds._read_consensus(None, "balance")

    def test_ocr_blind_trust_clipboard_when_configured(self, monkeypatch):
        monkeypatch.setenv("WININ_READ_OCR_UNAVAILABLE", "trust_clipboard")
        _patch(monkeypatch, ({"balance": 50.0}, ""), (None, "no engine"))
        assert ds._read_consensus(None, "balance") == {"balance": 50.0}

    def test_form_disagreement_is_not_fatal(self, monkeypatch):
        # 'form' is not a consensus-required (money) kind → warn + trust clipboard.
        monkeypatch.delenv("WININ_READ_CONSENSUS_KINDS", raising=False)
        _patch(monkeypatch,
               ({"page_title": "Adjust Balance", "form_visible": True}, ""),
               ({"page_title": "Search", "form_visible": False}, ""))
        assert ds._read_consensus(None, "form")["page_title"] == "Adjust Balance"


# ─── OCR-03: _read routes rpa+ocr to consensus ───────────────────────────────

def test_read_dispatch_routes_to_consensus(monkeypatch):
    monkeypatch.setattr(ds, "_READ_BACKEND", "rpa+ocr")
    _patch(monkeypatch, ({"balance": 12.0}, ""), ({"balance": 12.0}, ""))
    out = ds._read(None, "balance", goal="", schema={}, max_steps=1)
    assert out == {"balance": 12.0}
