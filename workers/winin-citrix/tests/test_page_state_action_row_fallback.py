"""The details page must stay identifiable when its heading does not OCR.

"Customer details" renders in the light orange page style and does not always
survive OCR; the action buttons below it are plain dark text and do. Measured on
the frames of 40 consecutive "no route exists from None" failures (first seen
2026-07-27 13:48Z, 104 occurrences): the heading band read exactly 'quick find'
in 40 of 40, while the action band read the customer action row in 40 of 40. The
page was identifiable the whole time, from a band already being captured.
"""
from dataclasses import dataclass

from winin_worker import page_state as PS


@dataclass
class Tok:
    text: str
    cx: int
    cy: int


def _at(band, words):
    lo, hi = band
    mid = (lo + hi) // 2
    return [Tok(w, 40 + i * 60, mid) for i, w in enumerate(words.split())]


def _observe(tokens):
    return PS.observe_page(None, tokens_fn=lambda _p: tokens)


# The two bands as they actually read, verbatim from the measured frames.
_DETAILS_ACTIONS = "| Back to search page| | Balance history || Bet history "
_BH_FILTER = "Transaction class: | Please select ... v"


def test_details_recovered_from_the_action_row_when_the_heading_is_gone():
    tokens = _at(PS.HEADING_BAND, "Quick find") + _at(PS.ACTION_BAND, _DETAILS_ACTIONS)
    assert _observe(tokens).screen == "details"


def test_balance_history_filter_row_is_NOT_mistaken_for_details():
    """The fallback must be specific. Balance history shows the filter form in the
    same band, and 25 known balance-history frames must not flip to 'details'."""
    tokens = _at(PS.HEADING_BAND, "Quick find") + _at(PS.ACTION_BAND, _BH_FILTER)
    assert _observe(tokens).screen != "details"


def test_a_readable_heading_still_wins():
    """The fallback is a fallback — it must not override a heading that OCR'd."""
    tokens = _at(PS.HEADING_BAND, "Balance history Quick find") + \
             _at(PS.ACTION_BAND, _DETAILS_ACTIONS)
    assert _observe(tokens).screen == "balance_history"


def test_a_lone_balance_history_token_is_not_enough():
    """'Balance history' alone is what the details page's own BUTTON says, so it
    cannot be the sole trigger — 'Back to search page' has to be there too."""
    tokens = _at(PS.HEADING_BAND, "Quick find") + _at(PS.ACTION_BAND, "Balance history")
    assert _observe(tokens).screen != "details"


def test_blank_screen_still_observes_as_None():
    """An unrecognisable page stays None — the caller fails closed on that."""
    assert _observe(_at(PS.HEADING_BAND, "Quick find")).screen is None
