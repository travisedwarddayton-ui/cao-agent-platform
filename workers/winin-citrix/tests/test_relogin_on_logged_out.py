"""A logged-out IWCS must re-authenticate itself, without locking the account.

WHAT KEPT HAPPENING
───────────────────
IWCS idles out overnight-into-morning: traffic keeps the session alive while
deposits flow, then drops off and the console logs itself out. Every deposit
after that is held with "could not reach the Customer search page (visible screen
is 'login')" until a human notices.

    2026-08-05   two deposits lost that way
    2026-08-06   07:10 PR $21.67 and 07:45 PR $22.84, while the 21 deposits
                 between 20:00 and 00:55 PR had all posted fine

'login' is not "the console is somewhere else". Clicking the Search nav can never
fix it, so every retry in assert_on_search_page was wasted motion and the deposit
was held for a reason about the console rather than the money.

`/iwcs-relogin` was built for precisely this the day before — and NOTHING CALLED
IT. Same reader-with-no-writer shape as the operator override that left yan
torres unpostable. This is the writer.

⚠️ THE CONSTRAINT THAT SHAPES ALL OF IT: the IWCS operator account is TWO-STRIKE.
A pipeline run processes many deposits in one tick, so a per-deposit re-auth
would spend both strikes in minutes and lock the account for everyone — the
outage this is meant to prevent, caused by the prevention. Hence a PROCESS-WIDE,
time-based rate limit rather than a per-run or per-deposit flag.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import search_subgraph as ss


def _reset(monkeypatch, cooldown=600):
    monkeypatch.setattr(ss, "_RELOGIN_COOLDOWN_S", cooldown)
    monkeypatch.setattr(ss, "_LAST_RELOGIN_AT", 0.0)


def test_one_attempt_is_allowed(monkeypatch):
    _reset(monkeypatch)
    assert ss._relogin_allowed() is True


def test_a_second_attempt_is_refused_within_the_cooldown(monkeypatch):
    """THE lockout guard. A tick with 20 held deposits must submit ONCE."""
    _reset(monkeypatch)
    assert ss._relogin_allowed() is True
    for _ in range(20):
        assert ss._relogin_allowed() is False, (
            "a second login submission inside the cooldown — this is how the "
            "two-strike account gets locked")


def test_the_attempt_is_recorded_BEFORE_the_login_runs(monkeypatch):
    """_relogin_allowed() stamps the clock as it returns True, so a crash mid
    login cannot let the next caller straight through to a second submission."""
    _reset(monkeypatch)
    before = ss._LAST_RELOGIN_AT
    ss._relogin_allowed()
    assert ss._LAST_RELOGIN_AT > before


def test_the_cooldown_eventually_expires(monkeypatch):
    """A console that logged out must not stay broken forever."""
    _reset(monkeypatch, cooldown=0)
    assert ss._relogin_allowed() is True
    assert ss._relogin_allowed() is True


def test_no_credentials_means_no_submission(monkeypatch):
    """Fail closed rather than submit an empty form against a 2-strike account."""
    for k in ("WININ_IWCS_USERNAME", "WININ_IWCS_PASSWORD",
              "IWCS_USERNAME", "IWCS_PASSWORD"):
        monkeypatch.delenv(k, raising=False)
    assert ss._relogin_in_place() is False


def test_a_raising_login_returns_false_not_an_exception(monkeypatch):
    """It runs inside the money path's gate; it must never turn a refusal into
    a crash."""
    monkeypatch.setenv("WININ_IWCS_USERNAME", "u")
    monkeypatch.setenv("WININ_IWCS_PASSWORD", "p")
    import winin_worker.access_subgraph as acc
    monkeypatch.setattr(acc, "build_subprocess_ops",
                        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("no display")))
    assert ss._relogin_in_place() is False


def test_it_only_fires_on_the_login_screen():
    """Guards scope creep: a re-auth must not be attempted for 'search',
    'details' or 'unknown' — those are navigation problems, not auth ones."""
    src = ss.assert_on_search_page.__doc__ or ""
    import inspect
    body = inspect.getsource(ss.assert_on_search_page)
    code = "\n".join(l for l in body.splitlines() if not l.strip().startswith("#"))
    assert 'screen == "login"' in code, "the re-auth is not gated on the login screen"
    assert "_relogin_allowed()" in code, "the rate limit is not consulted"


def test_the_light_path_is_used_not_a_rebuild():
    """It must drive access_subgraph nodes in place — never pkill/StoreFront."""
    import inspect
    body = inspect.getsource(ss._relogin_in_place)
    code = "\n".join(l for l in body.splitlines() if not l.strip().startswith("#"))
    assert "pkill" not in code
    assert "storefront_login" not in code
    for node in ("locate_fields", "iwcs_login", "verify_logged_in"):
        assert node in code, f"{node} not driven"
