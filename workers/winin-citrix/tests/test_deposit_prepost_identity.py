"""/deposit must be able to post at all, and still refuse a real mismatch.

pre_post_sync refreshes the per-customer mirror before the duplicate gate. It
drives a READ (search + balance-history scrape); money moves later, elsewhere.

DepositRequest carried no customer name, so expected_name was None on every call.
64d448e then made "no expectation to compare" fail closed, and pre_post_sync is
default-ON, so from 2026-07-27 20:29 EVERY armed post died at this gate:

    pre_post_sync (money gate): live per-customer ledger sync failed
    (search: customer on screen is 'Carlos Zayas' but the email expected None
     -- refusing to operate on a mismatched customer)

Proven by attempting a real $5.00 post on 2026-07-28 03:47 PR. It failed closed,
which is the right direction -- but a gate that can never pass is an outage, not
a safety property.
"""
import inspect

from winin_worker import deposit_subgraph as D
from winin_worker.http_server import DepositRequest


def test_deposit_request_can_carry_the_customer_name():
    assert "expected_name" in DepositRequest.model_fields, \
        "with no name field the pre-post identity comparison has nothing to compare"


def test_prepost_read_leg_opts_out_of_the_no_expectation_refusal():
    src = inspect.getsource(D._live_customer_ledger_sync)
    assert '"require_expectation": False' in src, \
        "the mirror-refresh READ must not inherit the money path's refuse-on-no-name rule"


def test_prepost_still_forwards_a_supplied_name_for_comparison():
    """Opting out of 'no expectation' must not stop comparing a name we DO have."""
    src = inspect.getsource(D._live_customer_ledger_sync)
    assert '"expected_name": expected_name' in src


def test_prepost_sync_fails_closed_when_the_sync_raises():
    """The gate's real job is unchanged: no proof of a fresh mirror -> no post."""
    def boom(phone, page, expected_name=None):
        raise RuntimeError("scrape exploded")

    st = D.pre_post_sync({"phone": "7873875436", "_sync_fn": boom,
                          "page": object(), "observe_only": False})
    assert "fail closed" in (st.get("error") or "")


def test_observe_only_still_skips_live_navigation():
    called = []
    st = D.pre_post_sync({"phone": "7873875436", "observe_only": True,
                          "_sync_fn": lambda *a, **k: called.append(1),
                          "page": object()})
    assert called == [] and not st.get("error")
