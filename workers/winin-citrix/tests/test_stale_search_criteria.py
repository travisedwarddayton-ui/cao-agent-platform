"""A criterion left by the PREVIOUS lookup must not silently empty this one.

THE LOSS THIS COMES FROM (2026-08-04)
────────────────────────────────────
Deposit 7874503261 ($20) was held as

    CUSTOMER NOT RESOLVED for 7874503261: search: phone 7874503261 did not
    resolve to a customer (landed on 'search') — failing closed (no customer)

for a customer who resolves fine on the phone alone — verified minutes earlier
and minutes later by /verify: `customer "Julio Rodriguez", Open, can_log_on
true`. The live search page at that moment held:

    Home phone:   7876886948     <- the PREVIOUS customer
    Mobile phone: (empty)

IWCS ANDs every populated criterion, so (Mobile=7874503261 AND
Home=7876886948) matches nobody. The failure is not a wrong answer, it is an
EMPTY one — and "No records found" is indistinguishable from "customer not
enrolled", which is why it was recorded as a resolution failure rather than a
dirty form.

`retry_on_home_phone` is what leaves it dirty: on a Mobile miss it types the
number into Home phone, and that value survives into the NEXT customer's
lookup. That leg already blanks Mobile for exactly this reason ("Clear the
mobile field first, or the two criteria AND together to nothing") — the
hardening was simply never applied in the other direction. Same one-sided fix
as the 2026-07-28 Home-phone recovery bug.

Clicking Clear is not enough on its own: the button can miss, and Chrome
autofill re-populates after it (the 2026-07-23 stale-value bug), which is why
First name is select-all+Deleted rather than trusted to Clear.

DETECT-AND-REPAIR, NOT ALWAYS-BLANK. Unconditionally blanking Home phone would
add a click to every single lookup and reorder the click stream the existing
tests pin. Repairing only on detection keeps the happy path byte-identical and
recovers the dirty case instead of refusing it.

THE FRAME-TRUST GUARD. The check reads the same readback screenshot the
Mobile-phone assertion uses, and runs ONLY once that screenshot has proven it
shows the form we just typed into (our own digits read back). Without that
anchor the frame may be an unrelated screen — under test, whatever the shared
:99 display happens to be showing — and "stale criteria" read off it would be
fiction. See the standing warning that several money-path tests read the live
display.
"""
import pathlib
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import search_subgraph as ss


class _Tok:
    def __init__(self, text, cx, cy):
        self.text, self.cx, self.cy = text, cx, cy
        self.x, self.y, self.w, self.h, self.conf = cx, cy, 10, 9, 0.96


class _Page:
    """Records the click/type stream so a test can assert what the form got."""

    def __init__(self):
        self.clicks, self.typed = [], []
        self.keyboard = self._KB(self)
        self.mouse = self._M(self)

    class _KB:
        def __init__(self, o): self.o = o
        def press(self, k): self.o.typed.append(("key", k))
        def type(self, t, delay=0): self.o.typed.append(("type", t))

    class _M:
        def __init__(self, o): self.o = o
        def click(self, x, y): self.o.clicks.append((x, y))

    def wait_for_timeout(self, ms): pass
    def screenshot(self): return b""


FORM = {
    "Mobile phone": (481, 491),
    "Home phone":   (481, 467),
    "First name":   (481, 419),
    "Search":       (451, 605),
    "Clear":        (495, 605),
}


def _run(monkeypatch, tokens):
    """Drive enter_phone with a controlled readback frame."""
    page = _Page()
    state = {"page": page, "digits": "7874503261", "coords": {}}
    monkeypatch.setattr(ss, "_locate_form_resilient", lambda _s: dict(FORM))
    monkeypatch.setattr(ss, "_tokens_from_screenshot", lambda _p: tokens,
                        raising=False)
    # enter_phone imports these INSIDE the function, so patch them at source.
    import subprocess
    import winin_worker.field_locator as fl
    monkeypatch.setattr(fl, "_tokens_from_screenshot", lambda _p: tokens)
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: None)
    monkeypatch.setattr(ss.os, "unlink", lambda _p: None)
    return state, page, ss.enter_phone(state)


def _clean_frame():
    """Our digits in Mobile; every other criterion empty."""
    return [_Tok("7874503261", 520, 491)]


def _dirty_frame():
    """Our digits in Mobile, AND the previous customer's number in Home phone."""
    return [_Tok("7874503261", 520, 491), _Tok("7876886948", 520, 467)]


def test_a_clean_form_is_left_alone(monkeypatch):
    """The happy path must not gain a single extra click."""
    state, page, out = _run(monkeypatch, _clean_frame())
    assert out.get("error") is None
    assert out.get("stale_criteria_repaired") is None
    # Clear, First name, Mobile phone, Search — and nothing else.
    assert page.clicks == [FORM["Clear"], FORM["First name"],
                           FORM["Mobile phone"], FORM["Search"]], page.clicks


def test_a_stale_home_phone_is_detected_and_repaired(monkeypatch):
    """The real 2026-08-04 condition: previous customer's number still in Home."""
    state, page, out = _run(monkeypatch, _dirty_frame())
    assert out.get("error") is None, "a repairable form must not fail the deposit"
    assert out.get("stale_criteria_repaired") == ["Home phone"]
    assert FORM["Home phone"] in page.clicks, "never went back to blank Home phone"
    # Our own criterion is re-asserted after the repair, and the search is the
    # LAST thing that happens.
    assert page.clicks[-1] == FORM["Search"]
    assert page.clicks.index(FORM["Mobile phone"]) < page.clicks.index(FORM["Search"])


def test_the_repair_blanks_rather_than_retypes(monkeypatch):
    """Home phone must end EMPTY — typing anything there re-creates the AND."""
    state, page, out = _run(monkeypatch, _dirty_frame())
    typed_values = [v for kind, v in page.typed if kind == "type"]
    assert "7876886948" not in typed_values, "re-typed the stale number"
    assert state["digits"] in typed_values


def test_an_untrusted_frame_never_invents_stale_criteria(monkeypatch):
    """No anchor -> no claim. Guards against acting on an unrelated screen.

    If the readback cannot even find our own digits, the frame is not this form,
    and anything else read off it is fiction. Several money-path tests share the
    live :99 display; a check that fired here would repair a form nobody typed in.
    """
    frame = [_Tok("9999999999", 520, 467)]        # no trace of our digits
    state, page, out = _run(monkeypatch, frame)
    assert out.get("stale_criteria_repaired") is None
    assert FORM["Home phone"] not in page.clicks


def test_a_mangled_mobile_readback_still_fails_closed(monkeypatch):
    """The pre-existing Citrix-input-loss guard must survive this change."""
    frame = [_Tok("7874503299", 520, 491)]        # wrong digits in OUR field
    state, page, out = _run(monkeypatch, frame)
    assert out.get("error") and "readback" in out["error"]
    assert FORM["Search"] not in page.clicks, "searched a mangled value"
