"""(2b) mirror-write-on-confirmation.

OUR posted deposit must be recorded into the LanceDB ledger mirror on ANY journal
ref — not only clean success. Previously the write was gated on `not error`, so a
posted-but-unverified deposit (journal captured, strict-zero balance drift from
unreliable OCR — the Juan/Ivan/Hector case) never got mirrored and a resend could
double-post because check_no_duplicate could not see it.
"""
import pytest

from winin_worker import http_server, iwcs_ledger_store


class _FakeStore:
    def __init__(self):
        self.rows = []

    def upsert_rows(self, rows):
        self.rows.extend(rows)
        return len(rows)


@pytest.fixture
def fake_store(monkeypatch):
    store = _FakeStore()
    monkeypatch.setattr(iwcs_ledger_store, "get_store", lambda: store)
    return store


def test_no_write_without_a_journal_ref(fake_store):
    wrote = http_server._mirror_our_post(
        phone_digits="9395551234", amount=20.0, ledger_ref=None,
        external_ref="WININ-x", note="n", bal_after=None,
        error="submitted without a journal ref", idempotency_key="WININ-x")
    assert wrote is False
    assert fake_store.rows == []


def test_writes_clean_success_with_balance(fake_store):
    wrote = http_server._mirror_our_post(
        phone_digits="9395551234", amount=20.0, ledger_ref="97263",
        external_ref="WININ-x", note="ATH Movil", bal_after=40.0,
        error=None, idempotency_key="WININ-x")
    assert wrote is True
    assert len(fake_store.rows) == 1
    row = fake_store.rows[0]
    assert row.credit_cents == 2000
    assert row.current_balance_cents == 4000            # balance recorded on clean success
    assert row.reconciled == iwcs_ledger_store.RECON_CLEAN
    assert row.is_ours == 1
    assert row.reference == "97263"
    assert row.ext_reference == "WININ-x"


def test_writes_on_error_path_but_drops_unreliable_balance(fake_store):
    # THE FIX: journal posted (ref present) but strict-zero errored on the
    # unreliable post-submit balance → STILL mirror-written (else a resend
    # double-posts), recording the form-verified amount, dropping the garbage
    # balance, and still RECON_CLEAN so the dup gate can find it.
    wrote = http_server._mirror_our_post(
        phone_digits="9395551234", amount=23.12, ledger_ref="97258",
        external_ref="WININ-ivan", note="ATH Movil",
        bal_after=202.0,  # OCR garbage (real 2026-07-22 Ivan case: read 202 for $23.12)
        error="balance drift: balance_after=202 delta=202.00 expected=23.12",
        idempotency_key="WININ-ivan")
    assert wrote is True
    assert len(fake_store.rows) == 1
    row = fake_store.rows[0]
    assert row.credit_cents == 2312                     # form-verified amount, not the garbage balance
    assert row.current_balance_cents is None            # unreliable balance dropped under error
    assert row.reconciled == iwcs_ledger_store.RECON_CLEAN  # findable by find_by_ext_reference
    assert row.is_ours == 1
    assert row.reference == "97258"
    assert row.ext_reference == "WININ-ivan"


def test_mirror_failure_is_swallowed(monkeypatch):
    # A mirror-write failure must NEVER fail the deposit (the money already moved).
    def _boom():
        raise RuntimeError("lancedb down")
    monkeypatch.setattr(iwcs_ledger_store, "get_store", _boom)
    wrote = http_server._mirror_our_post(
        phone_digits="9395551234", amount=5.0, ledger_ref="99999",
        external_ref="WININ-y", note="n", bal_after=10.0, error=None,
        idempotency_key="WININ-y")
    assert wrote is False   # swallowed, no raise
