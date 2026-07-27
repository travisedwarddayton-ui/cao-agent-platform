"""A refusal and a wrong-amount post must not share a label.

Both fail strict_zero_check, but they demand opposite responses: an unchanged
balance means nothing moved and a deliberate re-post is safe; a delta that is
neither 0 nor the amount means money moved that we did not ask for, and a retry
compounds it. Both previously reported "balance drift".

Decided from arithmetic, not from a banner: searched 306 call frames, 173
walkthrough states and 377 transcript segments on 2026-07-28 — IWCS's rejection
wording appears nowhere, so the error-keyword scan is ungrounded for this case.
"""
from winin_worker.deposit_subgraph import strict_zero_check


def _state(before, after, amount):
    return {"balance_before": before, "balance_after": after,
            "amount": amount, "submitted": True}


def test_exact_move_verifies():
    st = strict_zero_check(_state(10.00, 15.00, 5.00))
    assert st.get("effect_verified") is True
    assert not st.get("error")


def test_unchanged_balance_is_NO_EFFECT_not_drift():
    st = strict_zero_check(_state(10.00, 10.00, 5.00))
    assert st.get("no_effect") is True
    assert "NO EFFECT" in st["error"]
    assert st.get("effect_verified") is not True


def test_wrong_amount_is_flagged_do_not_retry():
    """$5 asked, $7 moved — the dangerous case."""
    st = strict_zero_check(_state(10.00, 17.00, 5.00))
    assert st.get("no_effect") is not True
    assert "DO NOT RETRY" in st["error"]
    assert st.get("effect_verified") is not True


def test_the_two_failures_carry_different_labels():
    no_eff = strict_zero_check(_state(10.00, 10.00, 5.00))["error"]
    wrong = strict_zero_check(_state(10.00, 17.00, 5.00))["error"]
    assert no_eff != wrong
    assert ("NO EFFECT" in no_eff) and ("NO EFFECT" not in wrong)


def test_half_cent_tolerance_still_holds():
    assert strict_zero_check(_state(10.00, 15.004, 5.00)).get("effect_verified") is True
