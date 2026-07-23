"""Reconciliation validation — deposit emails must balance the IWCS ledger.

Grounded in the four real deposits verified live against IWCS 2026-07-23. Every
one was a DOUBLE (employee+bot, or bot+bot for Juan) that an operator already
reversed, so each still BALANCES to its single email amount. The over/under tests
pin the failure modes: an UNcorrected double (over) and a missing post (under).
"""
from winin_worker.reconcile import reconcile_customer, net_iwcs_deposits_cents


def _topup(cents):
    return {"tx_type": "Account top-up", "credit_cents": cents, "debit_cents": 0}


def _down(cents, desc="Duplicate deposit"):
    return {"tx_type": "Account down", "credit_cents": 0, "debit_cents": cents, "description": desc}


def _stake(cents):
    return {"tx_type": "Stake", "credit_cents": 0, "debit_cents": cents}


# ─── the four real reconciliations (all balance after the operator's reversal) ──

def test_hector_balances_after_reversal():
    # email $10; IWCS: ldiaz +10, bot +10, c.saavedra -10 (Duplicate) → net 10
    r = reconcile_customer(email_requests_cents=[1000],
                           iwcs_rows=[_topup(1000), _topup(1000), _down(1000)],
                           customer="Hector Luis R")
    assert r["balanced"] is True
    assert r["iwcs_net_deposit_cents"] == 1000
    assert r["verdict"] == "balanced"


def test_manuel_balances_after_reversal():
    r = reconcile_customer(email_requests_cents=[2000],
                           iwcs_rows=[_topup(2000), _topup(2000), _down(2000)])
    assert r["balanced"] and r["iwcs_net_deposit_cents"] == 2000


def test_juan_bot_double_of_employee_post_balances():
    # email $50; IWCS: gmora +50 (legit), bot +50, bot +50, c.saavedra -100 → net 50
    r = reconcile_customer(email_requests_cents=[5000],
                           iwcs_rows=[_topup(5000), _topup(5000), _topup(5000), _down(10000)])
    assert r["balanced"] and r["iwcs_net_deposit_cents"] == 5000


def test_ivan_balances_after_recovery():
    # email $23.12; Suso +23.12, bot +23.12, recovered -23.12 → net 23.12
    r = reconcile_customer(email_requests_cents=[2312],
                           iwcs_rows=[_topup(2312), _topup(2312), _down(2312)])
    assert r["balanced"] and r["iwcs_net_deposit_cents"] == 2312


# ─── failure modes ──────────────────────────────────────────────────────────

def test_uncorrected_double_flags_over_credited():
    # bot doubled a $10 deposit and it was NOT reversed → IWCS holds $20 for a $10 email
    r = reconcile_customer(email_requests_cents=[1000],
                           iwcs_rows=[_topup(1000), _topup(1000)])
    assert not r["balanced"]
    assert r["verdict"] == "over_credited"
    assert r["discrepancy_cents"] == 1000   # $10 over — operator must top down


def test_missing_deposit_flags_under_credited():
    r = reconcile_customer(email_requests_cents=[1000], iwcs_rows=[])
    assert r["verdict"] == "under_credited"
    assert r["discrepancy_cents"] == -1000   # $10 owed


def test_stakes_and_returns_are_excluded_from_the_deposit_net():
    rows = [_topup(1000), _stake(500),
            {"tx_type": "Return", "credit_cents": 300, "debit_cents": 0}]
    assert net_iwcs_deposits_cents(rows) == 1000   # only the top-up is a deposit
    assert reconcile_customer(email_requests_cents=[1000], iwcs_rows=rows)["balanced"]


def test_two_distinct_same_amount_deposits_need_two_emails():
    # A customer who legitimately deposited $10 twice (two emails) balances against
    # two IWCS top-ups — NOT flagged as a double.
    r = reconcile_customer(email_requests_cents=[1000, 1000],
                           iwcs_rows=[_topup(1000), _topup(1000)])
    assert r["balanced"] and r["iwcs_net_deposit_cents"] == 2000
