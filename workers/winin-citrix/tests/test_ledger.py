"""Offline tests for the IWCS ledger mirror: parser, integrity check, store,
and scrape-graph structure. No display, no network, no Citrix.

The parser test runs against a REAL captured Balance-history screenshot when one
is present (the file the live scrape produced); otherwise it's skipped so CI
without the asset still passes.
"""

import os
import pathlib
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from winin_worker import ledger_parse as LP  # noqa: E402
from winin_worker.ledger_parse import RawLedgerRow, verify_running_balance, _money_to_cents  # noqa: E402


# ─── money parsing ───────────────────────────────────────────────────────────

@pytest.mark.parametrize("s,cents", [
    ("5.00", 500), ("0.00", 0), ("1,325.00", 132500), ("9.17", 917),
    ("$50.00", 5000), ("", None), (None, None), ("10", 1000), ("garbage", None),
])
def test_money_to_cents(s, cents):
    assert _money_to_cents(s) == cents


# ─── running-balance integrity (the trust gate) ──────────────────────────────

def _row(tid, dr, cr, cur):
    return RawLedgerRow(str(tid), "07/21/2026", "Stake", f"TR-{tid}", str(tid),
                        "Slip", "", "USD", f"{dr/100:.2f}", f"{cr/100:.2f}",
                        f"{cur/100:.2f}", f"{cur/100:.2f}", f"{cur/100:.2f}")


def test_running_balance_clean_chain():
    # oldest-first: 0 +500cr =500, -500dr =0, +1325cr =1325
    rows = [_row(1, 0, 0, 0), _row(2, 0, 500, 500), _row(3, 500, 0, 0),
            _row(4, 0, 1325, 1325)]
    v = verify_running_balance(rows)
    assert v[0] == "unverifiable"          # first row, no predecessor
    assert v[1:] == ["clean", "clean", "clean"]


def test_running_balance_flags_a_break():
    # row 3's balance can't follow from row 2 → quarantined_math
    rows = [_row(1, 0, 0, 100), _row(2, 0, 100, 200), _row(3, 0, 0, 999)]
    v = verify_running_balance(rows)
    assert v[2] == "quarantined_math"


def test_running_balance_unreadable_current_quarantines():
    rows = [_row(1, 0, 0, 0), RawLedgerRow("2", "d", "Stake", "r", "e", "", "",
            "USD", "5.00", "0.00", None, None, None)]
    v = verify_running_balance(rows)
    assert v[1] == "quarantined_math"       # no current balance → not trusted


# ─── parser against a real screenshot (if present) ───────────────────────────

REAL_SHOT = pathlib.Path("/tmp/winin-ops/balhist_results.png")


@pytest.mark.skipif(not REAL_SHOT.exists(), reason="no captured Balance-history screenshot")
def test_parser_on_real_screenshot():
    from PIL import Image
    rows = LP.parse_ledger_table(Image.open(REAL_SHOT))
    assert len(rows) >= 8, "should parse the visible ledger rows"
    for r in rows:
        assert r.transaction_id.isdigit()
        # amounts parse to cents or None, never crash
        _money_to_cents(r.debit_amount)
        _money_to_cents(r.current_balance)
    # at least most rows reconcile on a contiguous single page
    verdicts = verify_running_balance(list(reversed(rows)))
    clean = verdicts.count("clean")
    assert clean >= len(rows) // 2


# ─── LanceDB store (temp dir, no lakehouse) ──────────────────────────────────

@pytest.fixture()
def store(tmp_path):
    from winin_worker.iwcs_ledger_store import IwcsLedgerStore
    return IwcsLedgerStore(uri=str(tmp_path / "cao_test"))


def _ledger_row(**kw):
    from winin_worker.iwcs_ledger_store import LedgerRow, RECON_CLEAN
    base = dict(customer_account="5555550100", customer_phone="5555550100",
                transaction_id=1, value_date="07/21/2026", tx_type="Stake",
                reference="TR-1", ext_reference="422", description="Slip",
                created_by_user="", ccy="USD", debit_cents=500, credit_cents=0,
                current_balance_cents=0, trading_balance_cents=0,
                reconciled=RECON_CLEAN, is_ours=0, scraped_at=1.0)
    base.update(kw)
    return LedgerRow(**base)


def test_store_upsert_is_idempotent(store):
    rows = [_ledger_row(transaction_id=1), _ledger_row(transaction_id=2, reference="TR-2")]
    store.upsert_rows(rows)
    store.upsert_rows(rows)   # again
    got = store.ledger_for(account="5555550100")
    assert len(got) == 2      # not 4 — keyed by (account, tid)


def test_store_query_by_phone_and_summary(store):
    store.upsert_rows([_ledger_row(transaction_id=i, reference=f"TR-{i}") for i in range(1, 4)])
    assert len(store.ledger_for(phone="5555550100")) == 3
    s = store.summary()
    assert s["n"] == 3 and s["clean"] == 3 and s["customers"] == 1


def test_store_find_by_ext_reference_only_clean(store):
    from winin_worker.iwcs_ledger_store import RECON_QUARANTINE_MATH
    store.upsert_rows([
        _ledger_row(transaction_id=1, reference="TR-1", ext_reference="AAA"),
        _ledger_row(transaction_id=2, reference="TR-2", ext_reference="BBB",
                    reconciled=RECON_QUARANTINE_MATH),
    ])
    assert len(store.find_by_ext_reference("AAA")) == 1   # clean → trusted
    assert store.find_by_ext_reference("BBB") == []       # quarantined → not trusted


def test_store_preserves_first_seen_on_reupsert(store):
    store.upsert_rows([_ledger_row(transaction_id=1)])
    first = store.ledger_for(account="5555550100")[0]["first_seen"]
    store.upsert_rows([_ledger_row(transaction_id=1, current_balance_cents=999)])
    row = store.ledger_for(account="5555550100")[0]
    assert row["first_seen"] == first          # preserved
    assert row["current_balance_cents"] == 999  # value updated


# ─── scrape graph structure + money-safety ───────────────────────────────────

def test_scrape_graph_is_readonly_structure():
    from winin_worker.ledger_scrape_subgraph import build_ledger_scrape_graph
    nodes = set(build_ledger_scrape_graph().get_graph().nodes) - {"__start__", "__end__"}
    assert nodes == {"normalize_layout", "open_balance_history", "run_search",
                     "scrape_pages", "verify_and_store"}


def test_scrape_module_has_no_write_verbs():
    """A ledger scrape is READ-ONLY. It must never click a money-moving control
    (Adjust account / Save / Submit)."""
    src = (ROOT / "src" / "winin_worker" / "ledger_scrape_subgraph.py").read_text()
    # Money-moving actions only ('submit'/'Search' here mean submitting a
    # read-only search filter, which is fine).
    for banned in ("Adjust account", "adjust_account", "click_adjust", "/deposit",
                   "deposit_subgraph", "voucher_subgraph"):
        assert banned not in src, f"scrape must not reference a write action: {banned}"


# ─── mirror-based double-post detection ──────────────────────────────────────

def test_find_matching_deposit_by_amount(store):
    import time as _t
    from winin_worker.iwcs_ledger_store import RECON_CLEAN, RECON_QUARANTINE_MATH
    now = _t.time()
    store.upsert_rows([
        _ledger_row(transaction_id=10, reference="TR-10", credit_cents=5000,
                    debit_cents=0, scraped_at=now),
        _ledger_row(transaction_id=11, reference="TR-11", credit_cents=2500,
                    debit_cents=0, scraped_at=now),
        # a $50 credit but quarantined → must NOT count as a confirmed duplicate
        _ledger_row(transaction_id=12, reference="TR-12", credit_cents=5000,
                    debit_cents=0, reconciled=RECON_QUARANTINE_MATH, scraped_at=now),
    ])
    hits = store.find_matching_deposit(phone="5555550100", amount_cents=5000, since_days=3)
    assert len(hits) == 1 and hits[0]["transaction_id"] == 10   # clean $50 only
    assert store.find_matching_deposit(phone="5555550100", amount_cents=9999) == []


def test_find_matching_deposit_respects_window(store):
    import time as _t
    now = _t.time()
    store.upsert_rows([
        _ledger_row(transaction_id=20, reference="TR-20", credit_cents=5000,
                    debit_cents=0, scraped_at=now - 30 * 86400),   # stale
        _ledger_row(transaction_id=21, reference="TR-21", credit_cents=5000,
                    debit_cents=0, scraped_at=now),                # fresh
    ])
    # since_days=3 excludes the 30-day-old row, keeps the fresh one.
    hits = store.find_matching_deposit(phone="5555550100", amount_cents=5000, since_days=3)
    assert len(hits) == 1 and hits[0]["transaction_id"] == 21


# ─── double-post gate wired into the deposit graph ───────────────────────────

def test_deposit_gate_refuses_on_ext_reference_duplicate(store):
    from winin_worker.deposit_subgraph import check_no_duplicate
    store.upsert_rows([_ledger_row(transaction_id=1, reference="TR-1", ext_reference="IDEM-XYZ",
                                   credit_cents=5000, debit_cents=0)])
    st = {"phone": "5555550100", "amount": 50.0, "idempotency_key": "IDEM-XYZ",
          "_dup_store": store}
    out = check_no_duplicate(st)
    assert out.get("error") and "already posted" in out["error"]


def test_deposit_gate_refuses_on_amount_match(store):
    import time as _t
    from winin_worker.deposit_subgraph import check_no_duplicate
    store.upsert_rows([_ledger_row(transaction_id=2, reference="TR-2", credit_cents=5000,
                                   debit_cents=0, scraped_at=_t.time())])
    st = {"phone": "5555550100", "amount": 50.0, "external_ref": "NEW-REF", "_dup_store": store}
    out = check_no_duplicate(st)
    assert out.get("error") and "double-post" in out["error"]


def test_deposit_gate_passes_when_no_duplicate(store):
    from winin_worker.deposit_subgraph import check_no_duplicate
    st = {"phone": "5555550100", "amount": 50.0, "external_ref": "FRESH-REF", "_dup_store": store}
    out = check_no_duplicate(st)
    assert not out.get("error")


def test_deposit_gate_skipped_in_observe_mode(store):
    from winin_worker.deposit_subgraph import check_no_duplicate
    store.upsert_rows([_ledger_row(transaction_id=3, reference="TR-3", credit_cents=5000, debit_cents=0)])
    st = {"phone": "5555550100", "amount": 50.0, "observe_only": True, "_dup_store": store}
    assert not check_no_duplicate(st).get("error")   # observe never posts → gate skipped


def test_find_uncertain_deposit_returns_nonclean(store):
    """G2: a same-amount credit that failed arithmetic verification is invisible
    to find_matching_deposit (data-quality), but find_uncertain_deposit surfaces
    it — the money gate must not read 'not clean' as 'not there'."""
    import time as _t
    from winin_worker.iwcs_ledger_store import RECON_QUARANTINE_MATH, RECON_UNVERIFIABLE
    now = _t.time()
    store.upsert_rows([
        _ledger_row(transaction_id=30, reference="TR-30", credit_cents=5000,
                    debit_cents=0, reconciled=RECON_QUARANTINE_MATH, scraped_at=now),
        _ledger_row(transaction_id=31, reference="TR-31", credit_cents=5000,
                    debit_cents=0, reconciled=RECON_UNVERIFIABLE, scraped_at=now),
        _ledger_row(transaction_id=32, reference="TR-32", credit_cents=5000,
                    debit_cents=0, scraped_at=now),                       # clean
    ])
    unc = store.find_uncertain_deposit(phone="5555550100", amount_cents=5000, since_days=3)
    assert {r["transaction_id"] for r in unc} == {30, 31}                 # only non-clean
    clean = store.find_matching_deposit(phone="5555550100", amount_cents=5000, since_days=3)
    assert [r["transaction_id"] for r in clean] == [32]                   # only clean


def test_deposit_gate_holds_on_uncertain_match(store):
    """G2 fail-closed: no CLEAN duplicate, but a non-clean same-amount credit →
    the gate refuses with needs_review rather than posting over it."""
    import time as _t
    from winin_worker.iwcs_ledger_store import RECON_QUARANTINE_MATH
    from winin_worker.deposit_subgraph import check_no_duplicate
    store.upsert_rows([_ledger_row(transaction_id=40, reference="TR-40", credit_cents=5000,
                                   debit_cents=0, reconciled=RECON_QUARANTINE_MATH,
                                   scraped_at=_t.time())])
    st = {"phone": "5555550100", "amount": 50.0, "external_ref": "FRESH", "_dup_store": store}
    out = check_no_duplicate(st)
    assert out.get("error") and "FAILED arithmetic verification" in out["error"]
    assert out.get("needs_review") is True


def test_uncertain_hold_killswitch_lets_it_pass(store, monkeypatch):
    """WININ_DUP_UNCERTAIN_HOLD=off reverts to clean-only behaviour (rollback lever)."""
    import time as _t
    from winin_worker.iwcs_ledger_store import RECON_QUARANTINE_MATH
    from winin_worker.deposit_subgraph import check_no_duplicate
    monkeypatch.setenv("WININ_DUP_UNCERTAIN_HOLD", "off")
    store.upsert_rows([_ledger_row(transaction_id=41, reference="TR-41", credit_cents=5000,
                                   debit_cents=0, reconciled=RECON_QUARANTINE_MATH,
                                   scraped_at=_t.time())])
    st = {"phone": "5555550100", "amount": 50.0, "external_ref": "FRESH2", "_dup_store": store}
    assert not check_no_duplicate(st).get("error")   # kill switch off → uncertain ignored


def test_deposit_graph_has_duplicate_gate_before_money_click():
    from winin_worker.deposit_subgraph import build_deposit_graph
    nodes = set(build_deposit_graph().get_graph().nodes)
    assert "check_no_duplicate" in nodes
