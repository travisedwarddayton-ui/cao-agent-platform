"""The Home-phone retry must self-heal a dimmed console, like the mobile leg does.

Regression for a $40 deposit (7872259578) that held on 2026-07-28 with
"form not locatable for the Home-phone retry". A stuck Chrome alert() hides the
form anchor; enter_phone dismissed it and re-located, retry_on_home_phone did
not — so the identical condition self-healed on one leg and failed the whole
graph on the other. The retry runs immediately after a Mobile search that found
nothing, which is exactly when the console is most likely to be dimmed.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import search_subgraph as ss


class _Page:
    """Records clicks/keys so the test can assert the retry really typed."""

    def __init__(self):
        self.typed = []

    class _KB:
        def __init__(self, outer):
            self.outer = outer

        def press(self, *_a, **_k):
            pass

        def type(self, text, **_k):
            self.outer.typed.append(text)

    class _Mouse:
        def click(self, *_a, **_k):
            pass

    @property
    def keyboard(self):
        return _Page._KB(self)

    @property
    def mouse(self):
        return _Page._Mouse()

    def wait_for_timeout(self, *_a, **_k):
        pass


FORM = {"Mobile phone": (10, 20), "Home phone": (10, 40), "Search": (50, 60)}


def _state(page):
    # deliberately NO reader / locate_form_fn: those short-circuit the recovery
    # (tests must not drive a live display), and this test is ABOUT the recovery.
    return {"page": page, "digits": "7872259578", "landing": "search"}


def test_home_phone_retry_recovers_after_dismissing_alert(monkeypatch):
    calls = {"n": 0}

    def fake_locate(_state):
        calls["n"] += 1
        return None if calls["n"] == 1 else FORM     # hidden, then visible

    monkeypatch.setattr(ss, "_locate_form_now", fake_locate)
    monkeypatch.setattr("winin_worker.normalize_window.dismiss_blocking_alerts",
                        lambda *_a, **_k: True)

    page = _Page()
    out = ss.retry_on_home_phone(_state(page))

    assert not out.get("error"), f"should have recovered, got {out.get('error')}"
    assert out.get("searched_field") == "home"
    assert page.typed == ["7872259578"], "the retry must actually type the number"
    assert calls["n"] == 2, "must re-locate after dismissing the alert"


def test_home_phone_retry_still_fails_closed_when_form_truly_absent(monkeypatch):
    """Recovery must not become 'try harder until you click something'."""
    monkeypatch.setattr(ss, "_locate_form_now", lambda _s: None)
    monkeypatch.setattr("winin_worker.normalize_window.dismiss_blocking_alerts",
                        lambda *_a, **_k: True)

    out = ss.retry_on_home_phone(_state(_Page()))
    assert "form not locatable" in (out.get("error") or ""), \
        "a genuinely absent form must still fail closed, never click a guess"


def test_recovery_is_skipped_when_a_test_injects_a_locator():
    """Injected-locator paths must never reach the live-display dismiss."""
    st = {"page": _Page(), "digits": "1", "landing": "search",
          "locate_form_fn": lambda _s: None}
    assert ss._locate_form_resilient(st) is None
