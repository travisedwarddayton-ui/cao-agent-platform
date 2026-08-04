"""A label the page-scale OCR failed to SEGMENT must not read as absent.

THE LOSS THIS COMES FROM (2026-08-04)
────────────────────────────────────
222 of 1,096 `locate_form` calls in the worker log — 20.3% — aborted a customer
lookup with "anchor 'Mobile phone' not found — failing closed", and each one
costs a deposit its IWCS lookup. Deposit 7874503261 ($20, 00:28 PR) failed this
way nine times in a row.

The label was never missing. The log line immediately before each failure is
`assert_on_search_page: visible screen='search'` — the graph was on the right
page. Measured on the live 1920x1080 frame, same image, same engine, varying
ONLY the render scale:

    1x   'Mobile phone' MISS       (357 tokens)
    2x   'Mobile phone' conf 0.95  (344 tokens)
    3x   'Mobile phone' conf 0.95  (359 tokens)

This is the failure `read_region_cropped` already documents ("Full-page OCR
silently drops short bold words... at page scale those words are too small for
the engine to segment") and solves by cropping and upscaling. `locate_field`
OCRs the whole page at native scale and never got the same treatment, so a
segmentation failure was indistinguishable from an absent label — and the
fail-closed branch turned it into a refused lookup.

WHY THE FIRST ATTEMPT AT THIS FIX WAS WRONG
───────────────────────────────────────────
Mapping each upscaled token's box back to native pixels BEFORE matching still
missed: `_find_label` buckets tokens into text lines with a fixed 12px window
(`round(cy / 12)`), and the halved boxes pushed 'Mobile' and 'phone:' into
different buckets. The mapped tokens still contained both words and the phrase
still did not match. So the whole location now runs in the retry pass's own
coordinates and only the final point converts back.

WHY THESE TESTS INJECT RATHER THAN RENDER
─────────────────────────────────────────
Real IWCS frames carry customer PII and stay off the repo. Drawing synthetic
small text is not a substitute either — measured across 5-10px, tesseract's
behaviour on flat synthetic glyphs is erratic and non-monotonic (8px reads at
1x but MISSES at 2x; 6px "hits" at 0.02 confidence), so a test built on it
would be testing the engine's mood, not this module's logic. The engine claim
is established once, above, on the real frame. What is asserted here is the
part that must not regress: that a miss triggers a retry, that the recovered
point is converted back to clickable pixels, and that an injected fixture is
never second-guessed.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "src"))

from winin_worker import field_locator as fl
from winin_worker.ocr_read import Token


def _label_tokens(scale: int):
    """'Mobile phone:' as the engine returns it, at `scale`x native geometry."""
    return [
        Token(text="Mobile", x=132 * scale, y=790 * scale,
              w=34 * scale, h=9 * scale, conf=0.95),
        Token(text="phone:", x=170 * scale, y=790 * scale,
              w=32 * scale, h=9 * scale, conf=0.95),
    ]


def _install(monkeypatch, *, native, upscaled):
    """Wire both token sources; record which scales the retry actually asked for."""
    asked = []
    monkeypatch.setattr(fl, "_tokens_from_screenshot", lambda _p: native)

    def fake_upscaled(_p, scale):
        asked.append(scale)
        return upscaled(scale)

    monkeypatch.setattr(fl, "_tokens_upscaled", fake_upscaled)
    return asked


def test_a_label_dropped_at_page_scale_is_recovered_by_the_retry(monkeypatch):
    """The whole point: a segmentation miss must not read as an absent label."""
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    _install(monkeypatch, native=noise, upscaled=lambda s: _label_tokens(s))

    hit = fl.locate_field("Mobile phone", "unused.png")
    assert hit is not None, (
        "page-scale OCR dropped the label and the upscale retry did not "
        "recover it — this is the 20.3% locate_form loss")
    assert hit.conf >= fl.MIN_LABEL_CONF


def test_the_recovered_hit_is_in_root_display_pixels(monkeypatch):
    """A retry hit must be clickable — i.e. in the SAME space as a 1x hit.

    The bug this guards: locating at 2x and forgetting to convert puts the click
    at roughly double the correct coordinates, which on a 1920x1080 display
    lands off-screen or on an unrelated control.
    """
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    _install(monkeypatch, native=noise, upscaled=lambda s: _label_tokens(s))
    retried = fl.locate_field("Mobile phone", "unused.png")

    # The same label, had the engine simply read it at 1x.
    _install(monkeypatch, native=_label_tokens(1), upscaled=lambda s: [])
    direct = fl.locate_field("Mobile phone", "unused.png")

    assert direct is not None
    assert 0 <= retried.x < 1920 and 0 <= retried.y < 1080, f"{retried} off-screen"
    assert abs(retried.x - direct.x) <= 2 and abs(retried.y - direct.y) <= 2, (
        f"retry landed at ({retried.x},{retried.y}) but the 1x path puts the "
        f"same label at ({direct.x},{direct.y}) — the scale conversion is wrong")


def test_a_label_found_at_1x_never_triggers_a_retry(monkeypatch):
    """The retry is strictly additive: it cannot move or override a real hit."""
    asked = _install(monkeypatch, native=_label_tokens(1),
                     upscaled=lambda s: _label_tokens(s))
    hit = fl.locate_field("Mobile phone", "unused.png")
    assert hit is not None
    assert asked == [], f"retried at {asked} despite a good native-scale hit"


def test_a_genuinely_absent_label_still_fails_closed(monkeypatch):
    """Recovery must not become invention. No label at any scale → None."""
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    asked = _install(monkeypatch, native=noise, upscaled=lambda s: noise)
    assert fl.locate_field("Mobile phone", "unused.png") is None
    assert asked, "never attempted the retry before failing closed"


def test_the_confidence_gate_still_applies_to_a_recovered_hit(monkeypatch):
    """A retry that reads the label BADLY must be refused, not trusted."""
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    faint = lambda s: [                                    # noqa: E731
        Token(text="Mobile", x=132 * s, y=790 * s, w=34 * s, h=9 * s, conf=0.20),
        Token(text="phone:", x=170 * s, y=790 * s, w=32 * s, h=9 * s, conf=0.20),
    ]
    _install(monkeypatch, native=noise, upscaled=faint)
    assert fl.locate_field("Mobile phone", "unused.png") is None


def test_an_injected_tokens_fn_is_the_sole_authority(monkeypatch):
    """Tests inject a token source; the retry must never second-guess it.

    Otherwise a test asserting fail-closed behaviour on an absent label would
    silently OCR the real file and could pass for the wrong reason.
    """
    asked = _install(monkeypatch, native=_label_tokens(1),
                     upscaled=lambda s: _label_tokens(s))
    absent = [Token(text="Something else", x=10, y=10, w=40, h=10, conf=0.99)]

    assert fl.locate_field("Mobile phone", "unused.png",
                           tokens_fn=lambda _p: absent) is None
    assert asked == [], "the retry re-read the screen behind an injected fixture"


def test_retry_is_configurable_and_off_means_off(monkeypatch):
    """`WININ_FIELD_RETRY_SCALES=""` restores the exact prior behaviour."""
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    asked = _install(monkeypatch, native=noise, upscaled=lambda s: _label_tokens(s))
    monkeypatch.setattr(fl, "_RETRY_SCALES", ())
    assert fl.locate_field("Mobile phone", "unused.png") is None
    assert asked == []


def test_locate_form_recovers_the_whole_form_from_a_retried_anchor(monkeypatch):
    """The anchor feeds every other row, so recovery has to reach locate_form."""
    noise = [Token(text="Account", x=10, y=10, w=50, h=9, conf=0.96)]
    _install(monkeypatch, native=noise, upscaled=lambda s: _label_tokens(s))
    form = fl.locate_form("unused.png")
    assert form is not None, "locate_form still failed closed on a recoverable anchor"
    assert "Mobile phone" in form and "Search" in form and "Clear" in form
    for name, (x, y) in form.items():
        assert 0 <= x < 1920 and 0 <= y < 1080, f"{name} at ({x},{y}) is off-screen"
