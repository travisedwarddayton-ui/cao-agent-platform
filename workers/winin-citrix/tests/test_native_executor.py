"""Offline tests for the native voucher execution wiring.

native_executor is import-light (no vision/anthropic), so the whole
request→VoucherState→response mapping is exercised with a fake compiled graph
and a fake page — no VPN, no display, no anthropic. This is the /voucher leg of
the deterministic native execute path.
"""
import pathlib
import sys

import pytest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.native_executor import (  # noqa: E402
    VOUCHER_RESPONSE_FIELDS, run_voucher_native,
)
from winin_worker.voucher_subgraph import VOUCHER_TYPE  # noqa: E402

FAKE_PAGE = object()  # voucher_subgraph never touches page in these fakes


class FakeVoucherGraph:
    """Stands in for the compiled voucher subgraph: merges a fixed result into
    the invoked state and records what it saw."""

    def __init__(self, result=None, raises=None):
        self.result = dict(result or {})
        self.raises = raises
        self.calls = 0
        self.seen = None

    def invoke(self, state):
        self.calls += 1
        self.seen = dict(state)
        if self.raises is not None:
            raise self.raises
        out = dict(state)
        out.update(self.result)
        return out


def _run(graph, **over):
    kw = dict(
        phone="7873474976",
        voucher_type=VOUCHER_TYPE,
        amount=130.0,
        page=FAKE_PAGE,
        note="ATH Movil 3/18/2026 1:27 PM Devo",
        graph=graph,
    )
    kw.update(over)
    return run_voucher_native(**kw)


def test_happy_path_maps_terminal_state():
    g = FakeVoucherGraph({"submitted": True, "voucher_amount": 130.0,
                          "confirmation_text": "Voucher saved", "voucher_ref": "V-1"})
    out = _run(g)
    assert out["submitted"] is True
    assert out["amount"] == 130.0
    assert out["confirmation_text"] == "Voucher saved"
    assert out["error"] is None
    assert out["phone"] == "7873474976"
    assert out["voucher_type"] == VOUCHER_TYPE
    # inputs threaded into the subgraph
    assert g.seen["deposit_amount"] == 130.0
    assert g.seen["is_first_deposit"] is True
    assert g.seen["note"] == "ATH Movil 3/18/2026 1:27 PM Devo"
    assert g.seen["page"] is FAKE_PAGE


def test_response_has_exactly_the_contract_fields():
    g = FakeVoucherGraph({"submitted": True, "voucher_amount": 130.0})
    out = _run(g)
    assert set(out.keys()) == set(VOUCHER_RESPONSE_FIELDS)


def test_wrong_voucher_type_is_refused_without_invoking():
    g = FakeVoucherGraph({"submitted": True})
    out = _run(g, voucher_type="Some Other Promo")
    assert out["submitted"] is False
    assert "refusing" in out["error"] and VOUCHER_TYPE in out["error"]
    assert g.calls == 0                        # never touched IWCS


def test_subgraph_error_propagates_not_submitted():
    g = FakeVoucherGraph({"submitted": False, "error": "voucher form not found"})
    out = _run(g)
    assert out["submitted"] is False
    assert out["error"] == "voucher form not found"


def test_subgraph_crash_surfaces_ambiguity():
    g = FakeVoucherGraph(raises=RuntimeError("xdotool died"))
    out = _run(g)
    assert out["submitted"] is False
    assert "crashed mid-flight" in out["error"]
    assert "verify IWCS state" in out["error"]


def test_not_first_deposit_skips_cleanly():
    # is_first_deposit=False → subgraph skips (no clicks); a no-op success.
    g = FakeVoucherGraph({"skipped": True, "submitted": False, "error": None})
    out = _run(g, is_first_deposit=False)
    assert out["submitted"] is False
    assert out["error"] is None
    assert g.seen["is_first_deposit"] is False


def test_amount_reflects_issued_cap_not_request():
    # A >$250 deposit: subgraph caps the voucher to 250; response echoes issued.
    g = FakeVoucherGraph({"submitted": True, "voucher_amount": 250.0})
    out = _run(g, amount=300.0)
    assert out["amount"] == 250.0
    assert g.seen["deposit_amount"] == 300.0   # subgraph receives the raw deposit


def test_evidence_path_is_last_screenshot():
    g = FakeVoucherGraph({"submitted": True, "voucher_amount": 130.0,
                          "screenshots": ["/w/a.png", "/w/b.png"]})
    out = _run(g)
    assert out["evidence_path"] == "/w/b.png"
