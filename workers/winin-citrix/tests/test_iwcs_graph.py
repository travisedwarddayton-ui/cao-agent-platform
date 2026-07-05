"""Offline tests for the end-to-end IWCS graph composition
(access→search→deposit→voucher).

The four subgraphs are injected as fakes (objects exposing ``.invoke``), so we
assert the COMPOSITION contract — the conditional gates and the always-runs
teardown sink — without a VPN, a display, or the app-leg coordinate calibration.
"""
import pathlib
import sys

import pytest

SRC = str(pathlib.Path(__file__).resolve().parents[1] / "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from winin_worker.iwcs_graph import build_iwcs_graph  # noqa: E402
from winin_worker.posting_ledger import (  # noqa: E402
    InMemoryPostingLedger,
    LedgerEntry,
)
from winin_worker.remediation_queue import InMemoryRemediationQueue  # noqa: E402


class FakeGraph:
    """Stands in for a compiled subgraph: returns a fixed result, records input."""

    def __init__(self, result):
        self.result = dict(result)
        self.seen = None
        self.calls = 0

    def invoke(self, state):
        self.calls += 1
        self.seen = dict(state)
        out = dict(state)
        out.update(self.result)
        return out


class FakeOps:
    def __init__(self):
        self.torn = 0

    def teardown(self):
        self.torn += 1


def _state(**over):
    s = {
        "ops": FakeOps(),
        "iwcs_username": "u", "iwcs_password": "p", "ica_path": "/tmp/x.ica",
        "phone": "5551234567", "customer_name": "Ada L", "amount": 130.0,
        "is_first_deposit": True, "idempotency_key": "k1",
        # Inject throwaway stores so the (real, lazily-built) compliance preflight,
        # record_posting, and remediation triage never touch the durable singletons —
        # keeps the suite hermetic.
        "ledger": InMemoryPostingLedger(),
        "remediation_queue": InMemoryRemediationQueue(),
    }
    s.update(over)
    return s


def _found(**over):
    """A search fake that resolves the customer (the happy gate)."""
    r = {"found": True, "customer": "Ada L"}
    r.update(over)
    return FakeGraph(r)


def test_full_happy_path_runs_all_legs_then_teardown():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert access.calls == 1 and search.calls == 1 and deposit.calls == 1 and voucher.calls == 1
    assert out["session_ready"] and out["customer_found"]
    assert out["deposit_submitted"] and out["voucher_submitted"]
    assert out["torn_down"] is True and st["ops"].torn == 1
    assert voucher.seen["deposit_amount"] == 130.0
    # search received the email's expected name to match against
    assert search.seen["expected_name"] == "Ada L"


def test_access_fail_skips_all_app_legs_but_tears_down():
    access = FakeGraph({"session_ready": False, "error": "tunnel"})
    search = _found()
    deposit = FakeGraph({"submitted": True})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 0 and deposit.calls == 0 and voucher.calls == 0   # never touched
    assert out["torn_down"] is True and st["ops"].torn == 1
    assert out.get("error")


def test_search_not_found_skips_deposit_but_tears_down():
    """A not-found / mismatched customer must never reach the money-moving legs."""
    access = FakeGraph({"session_ready": True})
    search = FakeGraph({"found": False, "error": "phone 5551234567 did not resolve to a customer"})
    deposit = FakeGraph({"submitted": True})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 1 and deposit.calls == 0 and voucher.calls == 0
    assert "search:" in out["error"]
    assert out["torn_down"] is True and st["ops"].torn == 1


def test_search_updates_customer_name_from_screen():
    """The name VERIFIED on screen overrides the email spelling downstream
    (the deposit Reason / voucher context use the authoritative name)."""
    access = FakeGraph({"session_ready": True})
    search = _found(customer="Ada Lovelace")
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    out = g.invoke(_state())
    assert out["customer_name"] == "Ada Lovelace"
    assert voucher.seen["customer_name"] == "Ada Lovelace"


def test_deposit_fail_skips_voucher_but_tears_down():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": False, "error": "coords not calibrated"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    st = _state()
    out = g.invoke(st)
    assert search.calls == 1 and deposit.calls == 1 and voucher.calls == 0
    assert "deposit:" in out["error"]
    assert out["torn_down"] is True and st["ops"].torn == 1


def test_not_first_deposit_skips_voucher():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    g = build_iwcs_graph(access, deposit, voucher, search)
    out = g.invoke(_state(is_first_deposit=False))
    assert deposit.calls == 1 and voucher.calls == 0
    assert out["deposit_submitted"] is True
    assert out["torn_down"] is True


def test_voucher_failure_is_non_fatal_deposit_stands():
    # D-007: a voucher error must NOT roll back the posted deposit.
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": False, "error": "voucher form not found"})
    g = build_iwcs_graph(access, deposit, voucher, search)
    out = g.invoke(_state())
    assert voucher.calls == 1
    assert out["deposit_submitted"] is True          # deposit stands
    assert out["voucher_submitted"] is False
    assert out["torn_down"] is True


def test_teardown_runs_even_if_ops_teardown_raises():
    class BoomOps:
        def teardown(self):
            raise RuntimeError("pkill failed")

    access = FakeGraph({"session_ready": False, "error": "x"})
    g = build_iwcs_graph(access, FakeGraph({}), FakeGraph({}), FakeGraph({}))
    out = g.invoke(_state(ops=BoomOps()))
    assert out["torn_down"] is True                  # marked done despite the raise


# ─── G10 Tier-3 reconcile handoff ────────────────────────────────────────────


def test_reconcile_recovers_unverified_deposit_then_runs_voucher():
    """Deposit landed but effect UNVERIFIED → reconcile recovers the ref, clears the
    error, and the voucher leg proceeds against the now-confirmed deposit."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: balance_after unreadable",
                         "value_date": "04/22/2026", "balance_after": 130.75})
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "JO-99"})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 1
    assert reconcile.seen["amount"] == 130.0
    assert out.get("error") is None                          # unverified error cleared
    assert out["deposit_result"]["ledger_ref"] == "JO-99"
    assert out["deposit_result"]["effect_verified"] is True
    assert out["voucher_submitted"] is True                  # voucher proceeded


def test_reconcile_failure_skips_voucher_and_keeps_error():
    """Reconcile fails closed → the deposit stays unverified, error stands, and NO
    voucher is issued against an unverified deposit."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: balance_after unreadable"})
    reconcile = FakeGraph({"reconciled": False, "error": "3 transactions match — ambiguous"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 1
    assert "UNVERIFIED" in (out.get("error") or "")
    assert out.get("voucher_submitted") is not True
    assert voucher.calls == 0


def test_clean_deposit_skips_reconcile():
    """A deposit with a confirmed ledger_ref never invokes reconcile."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "SHOULD-NOT-BE-USED"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(_state())
    assert reconcile.calls == 0
    assert out["deposit_result"]["ledger_ref"] == "L1"
    assert out["voucher_submitted"] is True


# ─── B1: AML / velocity preflight + posting-ledger record ──────────────────────


def test_compliance_over_cap_blocks_deposit():
    """A deposit over the per-transaction cap is withheld by the preflight — the
    money-moving deposit leg and the voucher NEVER run, and the session tears down."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(_state(amount=3000.0))
    assert out["compliance_approved"] is False
    assert "compliance" in (out.get("error") or "")
    assert deposit.calls == 0 and voucher.calls == 0     # never reached the money leg
    assert out["torn_down"] is True


def test_verified_deposit_records_posting():
    """A confirmed deposit is appended to the durable ledger (idempotency_key → row),
    so future velocity checks count it and a re-run is de-duplicable."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-7",
                         "effect_verified": True, "value_date": "07/05/2026"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(
        _state(ledger=ledger, idempotency_key="req-xyz"))
    assert out["compliance_approved"] is True
    assert out["posting_recorded"] is True
    rec = ledger.find_by_key("req-xyz")
    assert rec is not None and rec.amount_cents == 13000 and rec.ledger_ref == "JO-7"


def test_unverified_deposit_left_pending_never_committed():
    """A landed-but-UNVERIFIED deposit (reconcile also failed) is never COMMITTED —
    velocity must not count money we could not confirm moved. The durable pending intent
    (B4) remains as PENDING so the next run can recover it, but it is excluded from the
    committed velocity sum and posting_recorded stays False."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: unreadable"})
    reconcile = FakeGraph({"reconciled": False, "error": "history unreadable"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(
        _state(ledger=ledger, idempotency_key="req-unv"))
    assert out.get("posting_recorded") is False
    row = ledger.find_by_key("req-unv")
    assert row is not None and row.status == "pending"        # recoverable, not committed
    assert ledger.sum_and_count("5551234567", since_ts=0.0) == (0, 0)  # excluded from velocity


def test_prior_recorded_history_blocks_over_daily_total():
    """The record→gate loop end-to-end: prior committed deposits in the ledger push the
    running daily total over the cap, so the orchestrator's preflight blocks the next
    deposit — proving run_compliance scopes history by the customer's phone."""
    from winin_worker.posting_ledger import now_epoch
    ts = now_epoch()
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="p1", customer_id="5551234567", amount=2500.0, ts=ts),
        LedgerEntry.make(idempotency_key="p2", customer_id="5551234567", amount=2400.0, ts=ts),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "L1"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=ledger, amount=200.0, idempotency_key="k-new"))
    assert out["compliance_approved"] is False       # 4900 prior + 200 = 5100 > 5000
    assert "daily total" in (out.get("error") or "")
    assert deposit.calls == 0


# ─── B2: idempotency / dedup enforcement ───────────────────────────────────────


class BoomLedger:
    """Ledger whose reads all fail — models a down store for fail-closed tests."""
    def find_by_key(self, key):
        raise RuntimeError("store offline")
    def sum_and_count(self, *a, **k):
        raise RuntimeError("store offline")
    def record(self, entry):
        raise RuntimeError("store offline")


def test_idempotent_replay_skips_deposit_and_voucher():
    """A request whose idempotency_key already committed is a safe replay: the ledger
    hit short-circuits BEFORE compliance and deposit — no second money move, no second
    voucher — surfacing the prior ledger_ref."""
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="k1", customer_id="5551234567",
                         amount=130.0, ts=1.0, ledger_ref="JO-PRIOR"),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    compliance = FakeGraph({"approved": True})
    deposit = FakeGraph({"submitted": True, "ledger_ref": "SHOULD-NOT-POST"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, compliance=compliance).invoke(
        _state(ledger=ledger, idempotency_key="k1"))
    assert out["deposit_duplicate"] is True
    assert compliance.calls == 0 and deposit.calls == 0 and voucher.calls == 0
    assert out["deposit_result"]["ledger_ref"] == "JO-PRIOR"
    assert out["deposit_result"]["duplicate"] is True
    assert out.get("error") is None            # a replay is success-equivalent, not an error
    assert out["torn_down"] is True


def test_new_key_proceeds_past_idempotency_to_deposit():
    """A never-seen idempotency_key is not a replay → flows on to compliance + deposit."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(
        _state(ledger=ledger, idempotency_key="fresh"))
    assert out.get("deposit_duplicate") is False
    assert deposit.calls == 1 and out["deposit_submitted"] is True


def test_idempotency_store_error_fails_closed_no_deposit():
    """If the ledger cannot be read, we cannot prove the request isn't a replay → fail
    closed and NEVER post."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(
        _state(ledger=BoomLedger(), idempotency_key="k1"))
    assert "idempotency" in (out.get("error") or "")
    assert deposit.calls == 0 and voucher.calls == 0
    assert out["torn_down"] is True


def test_record_then_replay_is_deduped_end_to_end():
    """Full loop: first run commits + records; a second run with the SAME key is deduped
    by that record — the money leg never fires twice."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    # run 1 — verified deposit records the posting
    d1 = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    out1 = build_iwcs_graph(access, d1, FakeGraph({"submitted": True}), search).invoke(
        _state(ledger=ledger, idempotency_key="once"))
    assert out1["posting_recorded"] is True and d1.calls == 1
    # run 2 — same key → deduped, deposit fake must NOT be invoked
    d2 = FakeGraph({"submitted": True, "ledger_ref": "JO-2"})
    out2 = build_iwcs_graph(access, d2, FakeGraph({}), search).invoke(
        _state(ledger=ledger, idempotency_key="once"))
    assert out2["deposit_duplicate"] is True and d2.calls == 0
    assert out2["deposit_result"]["ledger_ref"] == "JO-1"


# ─── B3: remediation triage of partial failures ────────────────────────────────


def test_unverified_deposit_enqueues_high_severity_remediation():
    """Deposit landed, effect UNVERIFIED, reconcile also failed → the money-state is
    captured durably as a high-severity item, not lost at teardown."""
    queue = InMemoryRemediationQueue()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "error": "effect UNVERIFIED: unreadable"})
    reconcile = FakeGraph({"reconciled": False, "error": "history unreadable"})
    voucher = FakeGraph({"submitted": True})
    out = build_iwcs_graph(access, deposit, voucher, search, reconcile).invoke(
        _state(remediation_queue=queue, idempotency_key="unv-1"))
    assert "deposit_unverified" in out["remediation_enqueued"]
    items = queue.open_items()
    assert len(items) == 1 and items[0].severity == "high"
    assert items[0].idempotency_key == "unv-1"
    assert out["torn_down"] is True                 # still tore the session down


def test_clean_success_enqueues_no_remediation():
    """A fully verified deposit + recorded posting + issued voucher triages nothing."""
    queue = InMemoryRemediationQueue()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    voucher = FakeGraph({"submitted": True, "voucher_ref": "V1"})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(
        _state(remediation_queue=queue, idempotency_key="ok-1"))
    assert out["remediation_enqueued"] == []
    assert queue.open_items() == []


def test_voucher_failure_after_commit_enqueues_low_severity():
    """D-007: a voucher failure is non-fatal to the deposit, but the customer is owed —
    so it is captured as a low-severity remediation item."""
    queue = InMemoryRemediationQueue()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    voucher = FakeGraph({"error": "voucher cap exceeded"})
    out = build_iwcs_graph(access, deposit, voucher, search).invoke(
        _state(remediation_queue=queue, idempotency_key="vf-1"))
    kinds = [it.kind for it in queue.open_items()]
    assert kinds == ["voucher_failed"]
    assert queue.open_items()[0].severity == "low"


def test_replay_enqueues_no_remediation():
    """A safe idempotent replay is not a partial failure — nothing to remediate."""
    queue = InMemoryRemediationQueue()
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="dup-1", customer_id="5551234567",
                         amount=130.0, ts=1.0, ledger_ref="JO-PRIOR"),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    out = build_iwcs_graph(access, FakeGraph({}), FakeGraph({}), search).invoke(
        _state(ledger=ledger, remediation_queue=queue, idempotency_key="dup-1"))
    assert out["deposit_duplicate"] is True
    assert queue.open_items() == []


# ─── B4: crash-safe submit — pending intent + recovery ─────────────────────────


def test_deposit_writes_pending_intent_before_the_leg():
    """run_deposit records a PENDING intent BEFORE invoking the deposit leg, so a hard
    crash mid-submit is recoverable. The deposit fake here 'crashes' by returning an
    unknown-outcome error; reconcile also fails → the row stays pending."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submit_dispatched": True,
                         "error": "submit dispatch error (money may have moved): boom"})
    reconcile = FakeGraph({"reconciled": False, "error": "history region live-gated"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search, reconcile).invoke(
        _state(ledger=ledger, idempotency_key="crash-1"))
    assert reconcile.calls == 1                       # dispatch marker triggered reconcile
    row = ledger.find_by_key("crash-1")
    assert row is not None and row.status == "pending"   # recoverable intent survives
    assert "deposit_unverified" in out["remediation_enqueued"]


def test_pending_intent_recovered_next_run_routes_to_reconcile_not_repost():
    """A PENDING intent from a prior (dead) run is detected by check_idempotency on the
    NEXT run and routed straight to reconcile — the deposit leg is NEVER re-invoked."""
    from winin_worker.posting_ledger import LedgerEntry, STATUS_PENDING
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="recov-1", customer_id="5551234567",
                         amount=130.0, ts=1.0, value_date="07/05/2026",
                         status=STATUS_PENDING),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "SHOULD-NOT-POST"})
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "JO-RECOVERED"})
    compliance = FakeGraph({"approved": True})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search, reconcile,
                           compliance=compliance).invoke(
        _state(ledger=ledger, idempotency_key="recov-1"))
    assert out["deposit_recovery"] is True
    assert deposit.calls == 0 and compliance.calls == 0   # never re-posted, no re-check
    assert reconcile.calls == 1
    # recovered → the pending intent is promoted to committed
    row = ledger.find_by_key("recov-1")
    assert row.status == "committed" and row.ledger_ref == "JO-RECOVERED"
    assert out["posting_recorded"] is True


def test_pending_recovery_that_finds_nothing_stays_pending_and_remediates():
    """If reconcile cannot confirm the money moved (history live-gated), recovery fails
    closed: the intent stays PENDING and a high-severity remediation item is enqueued —
    never a blind re-post, never a false commit."""
    from winin_worker.posting_ledger import LedgerEntry, STATUS_PENDING
    from winin_worker.remediation_queue import InMemoryRemediationQueue
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="recov-2", customer_id="5551234567",
                         amount=130.0, ts=1.0, status=STATUS_PENDING),
    ])
    queue = InMemoryRemediationQueue()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True})
    reconcile = FakeGraph({"reconciled": False, "error": "history region live-gated"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search, reconcile).invoke(
        _state(ledger=ledger, remediation_queue=queue, idempotency_key="recov-2"))
    assert deposit.calls == 0
    assert ledger.find_by_key("recov-2").status == "pending"     # never falsely committed
    assert [it.kind for it in queue.open_items()] == ["deposit_unverified"]
    assert queue.open_items()[0].severity == "high"


def test_pending_intent_write_failure_fails_closed_no_deposit():
    """If the durable intent cannot be written, the deposit is NOT attempted (an
    unrecoverable post is worse than a blocked one)."""
    class NoWriteLedger(InMemoryPostingLedger):
        def find_by_key(self, key):
            return None                     # pass the idempotency check
        def record(self, entry):
            raise RuntimeError("disk full")
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=NoWriteLedger(), idempotency_key="noint-1"))
    assert deposit.calls == 0
    assert "pending-intent write failed" in (out.get("error") or "")


# ─── B5: deterministic value-date stamping ─────────────────────────────────────


def test_deposit_stamps_value_date_when_absent():
    """With no value_date supplied, run_deposit stamps today's server-tz date and it
    flows into the durable pending intent (so reconcile has a real anchor)."""
    ledger = InMemoryPostingLedger()
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    out = build_iwcs_graph(access, deposit, FakeGraph({"submitted": True}), search).invoke(
        _state(ledger=ledger, idempotency_key="vd-1"))   # no value_date in state
    from winin_worker.value_date import is_valid_value_date
    assert is_valid_value_date(out["value_date"])
    assert deposit.seen.get("value_date") is None or is_valid_value_date(out["value_date"])
    row = ledger.find_by_key("vd-1")
    assert row is not None and is_valid_value_date(row.value_date)


def test_deposit_preserves_supplied_valid_value_date():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    out = build_iwcs_graph(access, deposit, FakeGraph({"submitted": True}), search).invoke(
        _state(idempotency_key="vd-2", value_date="03/14/2026"))
    assert out["value_date"] == "03/14/2026"


def test_deposit_rejects_malformed_value_date_fails_closed():
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(idempotency_key="vd-3", value_date="2026-03-14"))    # ISO, not MM/DD/YYYY
    assert deposit.calls == 0
    assert "invalid value_date" in (out.get("error") or "")


# ─── idempotency KEY-COLLISION guard (a hit is only a replay if it's the SAME request) ─


def test_key_collision_different_customer_fails_closed():
    """A committed prior entry under the same key but a DIFFERENT customer must NOT be
    treated as a replay — that would skip a legitimate deposit. Fail closed, no post."""
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="shared", customer_id="5559999999",
                         amount=130.0, ts=1.0, ledger_ref="JO-OTHER"),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=ledger, idempotency_key="shared"))   # this request: phone 5551234567
    assert "collides" in (out.get("error") or "")
    assert out.get("deposit_duplicate") is not True
    assert out.get("deposit_recovery") is not True
    assert deposit.calls == 0


def test_key_collision_different_amount_fails_closed():
    """Same key + same customer but a DIFFERENT amount ⇒ the key was reused for another
    deposit ⇒ fail closed rather than silently returning the prior amount's ref."""
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="shared", customer_id="5551234567",
                         amount=500.0, ts=1.0, ledger_ref="JO-500"),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=ledger, idempotency_key="shared", amount=130.0))
    assert "collides" in (out.get("error") or "")
    assert deposit.calls == 0


def test_pending_intent_collision_does_not_recover_wrong_request():
    """A PENDING intent under the same key but a different customer must NOT trigger the
    recovery path (which would reconcile the wrong customer's money) — fail closed."""
    from winin_worker.posting_ledger import LedgerEntry as LE, STATUS_PENDING
    ledger = InMemoryPostingLedger([
        LE.make(idempotency_key="shared", customer_id="5559999999", amount=130.0,
                ts=1.0, status=STATUS_PENDING),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    reconcile = FakeGraph({"reconciled": True, "ledger_ref": "WRONG"})
    out = build_iwcs_graph(access, FakeGraph({}), FakeGraph({}), search, reconcile).invoke(
        _state(ledger=ledger, idempotency_key="shared"))
    assert "collides" in (out.get("error") or "")
    assert out.get("deposit_recovery") is not True
    assert reconcile.calls == 0


def test_matching_request_is_still_a_valid_replay():
    """Guard is not over-eager: same key + same customer + same amount is a real replay."""
    ledger = InMemoryPostingLedger([
        LedgerEntry.make(idempotency_key="same", customer_id="5551234567",
                         amount=130.0, ts=1.0, ledger_ref="JO-OK"),
    ])
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=ledger, idempotency_key="same", amount=130.0))
    assert out["deposit_duplicate"] is True and deposit.calls == 0
    assert out["deposit_result"]["ledger_ref"] == "JO-OK"
    assert out.get("error") is None


# ─── concurrency: the pending-intent write is the atomic claim ─────────────────


class LostRaceLedger(InMemoryPostingLedger):
    """Models the check-then-act race: find_by_key sees nothing (as at check time), but
    record() returns False (a concurrent run inserted the key in the window)."""
    def find_by_key(self, key):
        return None
    def sum_and_count(self, *a, **k):
        return (0, 0)                       # compliance approves
    def record(self, entry):
        return False                        # this run LOST the claim


def test_lost_idempotency_claim_does_not_double_post():
    """If a concurrent run won the idempotency claim between our check and our pending
    write, this run must NOT also post — fail closed, deposit leg never invoked."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "X"})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(ledger=LostRaceLedger(), idempotency_key="raced"))
    assert "already claimed" in (out.get("error") or "")
    assert deposit.calls == 0               # never double-posted
    assert out["torn_down"] is True


def test_won_claim_proceeds_to_deposit():
    """The normal case (fresh key, claim won) still posts."""
    access = FakeGraph({"session_ready": True})
    search = _found()
    deposit = FakeGraph({"submitted": True, "ledger_ref": "JO-1", "effect_verified": True})
    out = build_iwcs_graph(access, deposit, FakeGraph({}), search).invoke(
        _state(idempotency_key="fresh-claim"))
    assert deposit.calls == 1 and out["deposit_submitted"] is True
