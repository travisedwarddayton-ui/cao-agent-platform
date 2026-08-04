"""The parent must never kill the StoreFront child before the child can finish.

THE OUTAGE THIS COMES FROM (2026-08-04)
──────────────────────────────────────
`/iwcs-full-login` ran the StoreFront login in a child process and killed it at a
hardcoded `timeout=90`, while the child's OWN configured waits total 450s:

    goto        60s x WININ_SF_GOTO_ATTEMPTS (3)   = 180s
    login       60s
    tile       120s
    ica         90s
                                                  ----
                                                    450s

Two individual child waits (tile 120s, ica 90s) each meet or exceed the parent's
ENTIRE budget. A cold login could therefore never succeed or report a real
error — it was always killed first. Every successful `/iwcs-full-login` in the
log took the cookie fast path ("server reused session, no login form shown",
~42s); every cold one died at exactly 90 seconds.

Consequence: `AuthFailureLatch` tripped seven times, three on 2026-08-04 alone,
each 503ing the ENTIRE money path until the worker was restarted — while the
monitor still read GREEN. And the kill can land AFTER the credential submission
but before the outcome is confirmed, leaving a partial auth against the SHARED AD
account: exactly the lockout risk the generous child waits were chosen to avoid.

HOW IT DRIFTED — a one-sided fix, the shape that recurred all session:
    e0054ed  introduced the parent's `timeout=90`
    5e22c2f  raised the child's tile/ICA waits for a marginal FortiGate tunnel,
             reasoning explicitly that they are "non-mutating ... so a bigger
             timeout is lockout-safe" — and never touched the parent.

THE FIX IS STRUCTURAL, NOT NUMERIC. The parent no longer carries a number; it
derives one from the same env vars the child reads. These tests assert the
invariant holds under every tuning, so the contradiction cannot come back by
someone raising one side again.
"""
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker.storefront_rpa import (child_budget_seconds,
                                         subprocess_timeout_seconds)

ROOT = pathlib.Path(__file__).resolve().parent.parent


def test_parent_timeout_exceeds_child_budget():
    """THE invariant. If this fails, a cold login cannot complete."""
    assert subprocess_timeout_seconds() > child_budget_seconds(), (
        f"parent {subprocess_timeout_seconds()}s <= child {child_budget_seconds()}s "
        "— the child will be killed before it can succeed or report")


def test_the_default_budget_matches_the_documented_waits():
    """Pins the arithmetic, including the goto RETRY that an earlier hand-written
    record missed (it recorded 330s by counting one goto instead of three)."""
    assert child_budget_seconds() == (60 * 3) + 60 + 120 + 90 == 450
    assert subprocess_timeout_seconds() == 480


def test_it_holds_when_ANY_child_wait_is_raised(monkeypatch):
    """The drift scenario, replayed: raise a child wait the way 5e22c2f did and
    the parent must follow on its own."""
    for var, bigger in (("WININ_SF_TILE_TIMEOUT_MS", "300000"),
                        ("WININ_SF_ICA_TIMEOUT_MS", "240000"),
                        ("WININ_SF_LOGIN_TIMEOUT_MS", "180000"),
                        ("WININ_SF_GOTO_TIMEOUT_MS", "120000"),
                        ("WININ_SF_GOTO_ATTEMPTS", "6")):
        monkeypatch.setenv(var, bigger)
        assert subprocess_timeout_seconds() > child_budget_seconds(), var
        monkeypatch.delenv(var)


def test_raising_a_wait_actually_moves_the_parent(monkeypatch):
    """Guards a derivation that silently ignores its inputs."""
    before = subprocess_timeout_seconds()
    monkeypatch.setenv("WININ_SF_TILE_TIMEOUT_MS", "300000")   # 120s -> 300s
    assert subprocess_timeout_seconds() == before + 180


def test_an_operator_can_still_force_a_value(monkeypatch):
    """Reintroducing the bug must be possible but DELIBERATE, never accidental."""
    monkeypatch.setenv("WININ_SF_SUBPROCESS_TIMEOUT_S", "90")
    assert subprocess_timeout_seconds() == 90
    assert subprocess_timeout_seconds() < child_budget_seconds()   # eyes open


def test_no_hardcoded_timeout_literal_survives_in_the_caller():
    """The regression that matters: someone reinstating `timeout=90`."""
    src = (ROOT / "src" / "winin_worker" / "http_server.py").read_text()
    call = re.search(r"winin_worker\.storefront_login[\s\S]{0,600}?\)", src)
    assert call, "could not locate the StoreFront subprocess call"
    # Strip comments first — the block deliberately NAMES the old `timeout=90`
    # to explain itself, and scanning raw text would flag that prose forever.
    body = "\n".join(l.split("#")[0] for l in call.group(0).splitlines())
    assert "timeout=_sf_timeout" in body, "the subprocess timeout is not derived"
    assert not re.search(r"timeout=\d", body), (
        "a literal timeout is back in the StoreFront subprocess call — that is "
        "the exact contradiction that took the money path down three times")
