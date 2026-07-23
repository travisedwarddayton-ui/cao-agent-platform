"""VALIDATE node — read our marker back, confirm exactly one, catch a double.

Pure verdict logic + node behavior. The read-back itself (check_deposit_posted)
is the flaky live RPA; here we inject it so the GATE LOGIC is proven.
"""
import winin_worker.deposit_subgraph as m
from winin_worker.deposit_subgraph import _validate_verdict, validate_posted_once


# ── pure verdict ────────────────────────────────────────────────────────────

def test_verdict_one_is_confirmed():
    v = _validate_verdict(1, "JO-97261")
    assert v.get("effect_verified") is True and "confirmed" in v["note"]


def test_verdict_two_or_more_is_double():
    v = _validate_verdict(2, "JO-97261")
    assert v.get("double_detected") is True and "DOUBLE POST" in v["error"]


def test_verdict_zero_with_journal_defers_not_fails():
    # IWCS said "Journal posted ID=X" -> it landed. A flaky read-back must not
    # fail a confirmed post; defer to reconciliation.
    v = _validate_verdict(0, "JO-97261")
    assert v.get("effect_verified") is True and "deferred" in v["note"] and "error" not in v


def test_verdict_zero_no_journal_is_not_landed():
    v = _validate_verdict(0, None)
    assert v.get("error") and "did not land" in v["error"]


# ── node behavior ───────────────────────────────────────────────────────────

def test_node_skips_on_observe_and_unsubmitted():
    assert validate_posted_once({"observe_only": True, "submitted": True}).get("error") is None
    assert validate_posted_once({"submitted": False}).get("error") is None


def test_node_flags_a_double(monkeypatch):
    monkeypatch.setattr(m, "_read_back_our_rows", lambda s: (2, True))
    out = validate_posted_once({"submitted": True, "ledger_ref": "JO-97261", "external_ref": "WININ-x"})
    assert out.get("double_detected") is True and "DOUBLE POST" in out["error"]


def test_node_confirms_a_single(monkeypatch):
    monkeypatch.setattr(m, "_read_back_our_rows", lambda s: (1, True))
    out = validate_posted_once({"submitted": True, "ledger_ref": "JO-97261", "external_ref": "WININ-x"})
    assert out.get("effect_verified") is True and out.get("error") is None


def test_node_inconclusive_with_journal_defers(monkeypatch):
    monkeypatch.setattr(m, "_read_back_our_rows", lambda s: (0, False))
    out = validate_posted_once({"submitted": True, "ledger_ref": "JO-97261", "external_ref": "WININ-x"})
    assert out.get("error") is None and "deferred to reconcile" in out.get("validate_note", "")


def test_node_inconclusive_no_journal_fails_closed(monkeypatch):
    monkeypatch.setattr(m, "_read_back_our_rows", lambda s: (0, False))
    out = validate_posted_once({"submitted": True, "ledger_ref": None, "external_ref": "WININ-x"})
    assert out.get("error") and "reconcile required" in out["error"]
