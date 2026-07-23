"""Reconciliation validation — deposit emails must balance the IWCS ledger.

Grounded in the four real deposits verified live against IWCS 2026-07-23. Every
one was a DOUBLE (employee+bot, or bot+bot for Juan) that an operator already
reversed, so each still BALANCES to its single email amount. The over/under tests
pin the failure modes: an UNcorrected double (over) and a missing post (under).
"""
from datetime import date

from winin_worker.reconcile import (
    reconcile_customer, net_iwcs_deposits_cents,
    parse_ath_email_subject, dedupe_ledger_rows,
    rows_in_window, emails_in_window,
)


# ─── date windowing (compare the same period on both sides) ─────────────────

def test_rows_in_window_filters_by_value_date():
    rows = [
        {"value_date": "07/22/2026", "credit_cents": 1000, "tx_type": "Account top-up"},
        {"value_date": "07/15/2026", "credit_cents": 5000, "tx_type": "Account top-up"},
        {"value_date": "07/22/2026 top-up", "credit_cents": 2000, "tx_type": "top-up"},  # trailing text
        {"value_date": "", "credit_cents": 9999, "tx_type": "top-up"},                    # unparseable -> dropped
    ]
    kept = rows_in_window(rows, date(2026, 7, 22), date(2026, 7, 22))
    assert len(kept) == 2
    assert net_iwcs_deposits_cents(kept) == 3000


def test_windowed_reconciliation_balances_for_one_day():
    # Hector on 07/22: employee +10, bot +10, reversal -10 -> net +10; one $10 email that day.
    iwcs = [
        {"value_date": "07/22/2026", "tx_type": "Account top-up", "credit_cents": 1000},
        {"value_date": "07/22/2026", "tx_type": "Account top-up", "credit_cents": 1000},
        {"value_date": "07/22/2026", "tx_type": "Account down", "description": "Duplicate deposit", "debit_cents": 1000},
        {"value_date": "07/15/2026", "tx_type": "Account top-up", "credit_cents": 5000},  # older, excluded
    ]
    emails = [{"amount_cents": 1000, "received_date": date(2026, 7, 22)},
              {"amount_cents": 5000, "received_date": date(2026, 7, 15)}]
    w0, w1 = date(2026, 7, 22), date(2026, 7, 22)
    day_emails = emails_in_window(emails, w0, w1)
    day_rows = rows_in_window(iwcs, w0, w1)
    r = reconcile_customer(email_requests_cents=[e["amount_cents"] for e in day_emails],
                           iwcs_rows=day_rows, customer="Hector")
    assert r["balanced"] is True and r["iwcs_net_deposit_cents"] == 1000


def test_emails_in_window_accepts_string_or_date():
    emails = [{"amount_cents": 100, "received_date": "07/22/2026"},
              {"amount_cents": 200, "received_date": date(2026, 7, 21)}]
    assert len(emails_in_window(emails, date(2026, 7, 22), date(2026, 7, 22))) == 1


# ─── email-request parsing (the request side) ───────────────────────────────

def test_parse_ath_subject_spanish():
    r = parse_ath_email_subject("Efrain Santiago Diaz-(787) 217-3655 te pagó $60.00")
    assert r == {"customer_name": "Efrain Santiago Diaz", "phone": "7872173655", "amount_cents": 6000}


def test_parse_ath_subject_english_and_commas():
    r = parse_ath_email_subject("Enrique Gutierrez-(787) 453-8237 paid you $1,200.00")
    assert r["phone"] == "7874538237" and r["amount_cents"] == 120000


def test_parse_non_ath_subject_returns_none():
    assert parse_ath_email_subject("Join today: Atlanta founder community") is None
    assert parse_ath_email_subject("") is None


# ─── journal-ref dedup (mirror-write row vs scraped row) ─────────────────────

def test_dedupe_collapses_mirror_write_and_scraped_same_journal():
    rows = [
        {"reference": "97255", "reconciled": "unverifiable", "credit_cents": 5000, "tx_type": "top-up"},   # our mirror-write
        {"reference": "JO-97255", "reconciled": "clean", "credit_cents": 5000, "tx_type": "Account top-up"},  # scraped
        {"reference": "TR-361578", "reconciled": "clean", "debit_cents": 500, "tx_type": "Stake"},           # unrelated stake
    ]
    out = dedupe_ledger_rows(rows)
    journals = [r for r in out if r.get("reference", "").upper().startswith("JO") or r.get("reference") == "97255"]
    assert len(journals) == 1                       # the two 97255 rows collapsed to one
    assert journals[0]["reconciled"] == "clean"     # kept the balance-verified row
    assert len(out) == 2                            # + the stake passed through


def test_dedupe_net_not_double_counted():
    # A bot post that our mirror ALSO recorded must count once toward net deposits.
    rows = [
        {"reference": "97261", "reconciled": "unverifiable", "credit_cents": 1000, "debit_cents": 0, "tx_type": "top-up"},
        {"reference": "JO-97261", "reconciled": "clean", "credit_cents": 1000, "debit_cents": 0, "tx_type": "Account top-up"},
    ]
    assert net_iwcs_deposits_cents(dedupe_ledger_rows(rows)) == 1000   # not 2000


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
