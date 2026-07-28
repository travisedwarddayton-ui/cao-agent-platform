"""Know what page you are on before you act on it.

THINK -> ACT -> OBSERVE, for navigation
=======================================
Every node in the RPA acts on a page. Until now each one decided which page it
was on from the WINDOW TITLE, via ``search_subgraph.classify_screen(titles)``,
whose docstring states the assumption plainly: "IWCS paints the Chrome tab as
'Integrated Wallet :: <screen>'". That assumption broke three ways in a single
morning (2026-07-27):

  * a page that sets no <title> made Chrome fall back to the bare URL, so
    classify_screen returned None and EVERY queue item failed closed to
    needs_review on a perfectly healthy session;
  * the same fallback made normalize_window's title lookup report "IWCS window
    not found" for a window that was right there;
  * "Balance history" stayed in the title across customers, so
    open_balance_history early-returned "already there" while the session was
    actually on Customer search — the button genuinely was not on that page.

The fix is not a better title regex. It is to stop assuming: OBSERVE the page
from its own CONTENT, THINK about whether it is the page this goal needs, and ACT
one step toward the right one. That is the same discipline the money leg already
uses (verify_form_visible, ground_on_live_state, strict_zero_check) and that the
pager fix adopted the same day (a click is believed only when the transaction ids
change). This module brings it to navigation.

Anchors are MEASURED, not invented — read off stored process-ledger frames for
customer 7874609517 on 2026-07-27:

    y144  page heading      "Customer search" | "Customer details" | "Balance history"
    y180  account banner    "Account number: 217718322", "Username: kikipr"
    y270  details actions   "Back to search page | Balance history | Bet history | ..."

Identity, not just page
=======================
Being on the right KIND of page is not enough. ``verify_and_store`` labels every
scraped row with the REQUESTED phone, not the customer on screen, so landing on
the right page for the wrong customer files one person's transactions under
another's account. So an observation carries the account number too, and
``ensure_page`` refuses on a mismatch rather than navigating around it.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

log = logging.getLogger(__name__)

# ── Measured anchors on the normalized 1920x1080 IWCS layout ────────────────
HEADING_BAND = (134, 156)     # y range holding the page heading
BANNER_BAND = (170, 244)      # y range holding the account summary
ACTION_BAND = (256, 286)      # y range holding the details-page action buttons
ACCOUNT_DATA_BAND = (300, 380)  # the labelled 'Account number:' field, larger type
                                # than the banner and the one that survives OCR

# Heading text -> canonical screen id. Matched on a normalized, lowercased join
# of the heading band, so OCR noise around the words does not defeat it.
# Ordered MOST SPECIFIC FIRST: a frame caught mid-navigation can carry two headings
# ("Customer detai Transactions search Quick find" was observed live), so the
# transitional match must win over the page it is leaving.
#
# Harvested from 89 frames / 53 situations in CAO.winin_process_ledger. "adjust
# balance" (9 frames) and "transactions search" were both OBSERVED yet previously
# unclassifiable, which meant the money form itself read as `unknown`.
# "customer detai" is a real OCR truncation of "customer details", not a typo.
_HEADINGS: tuple[tuple[str, str], ...] = (
    ("transactions search", "transactions_search"),
    ("adjust balance", "adjust_balance"),
    ("customer details", "details"),
    ("customer detai", "details"),      # observed truncation
    ("balance history", "balance_history"),
    ("customer search", "search"),
    ("bet history", "bet_history"),     # UNOBSERVED: inferred from the action row
)

# The login page has no heading in that band; it is recognised by its own marks.
_LOGIN_MARKS = ("integrated wallet", "playsports")

_ACCOUNT_RE = re.compile(r"\b(\d{6,12})\b")


class PageStateError(RuntimeError):
    """Could not reach (or confirm) the required page. Always fail closed."""


@dataclass
class PageObservation:
    """What the screen actually shows — never what we hoped it would show."""
    screen: Optional[str]                 # canonical id, or None if unrecognised
    account: Optional[str] = None         # account number read from the banner
    heading_text: str = ""                # raw heading join, for error messages
    tokens: list = field(default_factory=list, repr=False)

    def is_customer_page(self) -> bool:
        return self.screen in ("details", "balance_history", "bet_history")


def _band(tokens, lo: int, hi: int) -> list:
    return [t for t in tokens if lo <= getattr(t, "cy", -1) <= hi]


def _first_account(tokens) -> Optional[str]:
    """The first 6-12 digit run in a band, or None. Kept separate so the two
    account reads below are provably the same read applied to two regions."""
    m = _ACCOUNT_RE.search(_join(tokens))
    return m.group(1) if m else None


def _join(tokens) -> str:
    return " ".join(t.text for t in sorted(tokens, key=lambda z: z.cx)).strip()


def _default_tokens(page) -> list:
    from .field_locator import _tokens_from_screenshot
    import tempfile
    b = page.screenshot()
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        fh.write(b)
        path = fh.name
    try:
        return list(_tokens_from_screenshot(path))
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def observe_page(page, *, tokens_fn: Optional[Callable[[Any], list]] = None) -> PageObservation:
    """OBSERVE — read the page's identity from its own content.

    Returns ``screen=None`` when nothing recognisable is on screen; that is a
    valid observation (a blank or still-loading page), not an error. The caller
    decides what to do with it, and the caller's default is to fail closed.
    """
    tokens = (tokens_fn or _default_tokens)(page)
    heading = _join(_band(tokens, *HEADING_BAND)).lower()
    screen: Optional[str] = None
    for needle, sid in _HEADINGS:
        if needle in heading:
            screen = sid
            break
    if screen is None:
        # FALLBACK: identify the details page by its ACTION ROW when the heading
        # is unreadable. "Customer details" is rendered in the light orange page
        # style and does not always survive OCR; the action buttons below it are
        # plain dark text and do. Measured over the frames of 40 consecutive
        # "no route exists" failures: the heading band read exactly 'quick find'
        # in 40 of 40 — the heading was simply absent — while the action band read
        #     '| back to search page| | balance history || bet history '
        # in 40 of 40. So the page was identifiable the whole time, from a signal
        # already being captured two bands down.
        #
        # This cannot be confused with balance_history, checked on 25 known
        # balance-history frames: there the same band reads
        #     'transaction class: | please select ... v'
        # (the filter form), and that page's heading OCRs reliably anyway (22/25).
        # Requiring 'back to search page' PLUS one of the customer-page buttons
        # keeps it specific — a lone 'balance history' token is exactly what the
        # details page's own button says.
        action = _join(_band(tokens, *ACTION_BAND)).lower()
        if "back to search" in action and ("balance history" in action
                                           or "bet history" in action):
            screen = "details"
            log.info("page_state: heading unreadable (%r) — details identified "
                     "from the action row instead", heading[:40])
    if screen is None:
        blob = " ".join(t.text for t in tokens).lower()
        if any(m in blob for m in _LOGIN_MARKS) and "customer" not in blob:
            screen = "login"

    # ACCOUNT IDENTITY IS READ TWICE, because the banner alone gets it wrong.
    #
    # The details page prints the account number in two places: the compressed
    # one-line banner (y~180) and the labelled "Account number:" field in the
    # Account data block (y~321). Only the banner was ever read, and at that font
    # size tesseract drops a digit: measured 2026-07-28 on four independent
    # process-ledger frames for one customer, the banner read 437915913 while the
    # page plainly showed 437915918, and the WRONG-CUSTOMER money gate refused a
    # correctly-loaded customer twelve times in an hour. Their ledger could not
    # sync at all, so their deposits could not reconcile.
    #
    # Measured over 80 frames from that window: where both bands read, 10 agreed
    # and 3 disagreed — every disagreement the same 8→3 misread, and the labelled
    # field right every time. Neither band is sufficient alone (37 banner-only,
    # 19 data-block-only), so both are read and the LABELLED field wins.
    #
    # This does not loosen the gate. The caller still requires the resolved
    # account to equal the expected one, so a disagreement can only ever change
    # WHICH read is compared — it can never turn a mismatch into a match unless
    # the labelled field itself says the customer we asked for.
    banner_acct = _first_account(_band(tokens, *BANNER_BAND))
    data_acct = _first_account(_band(tokens, *ACCOUNT_DATA_BAND))
    account = data_acct or banner_acct
    if banner_acct and data_acct and banner_acct != data_acct:
        log.warning("page_state: account read DISAGREES — banner=%r, labelled field=%r; "
                    "trusting the labelled field", banner_acct, data_acct)

    log.info("page_state: screen=%r account=%r heading=%r", screen, account, heading[:60])
    return PageObservation(screen=screen, account=account,
                           heading_text=heading, tokens=tokens)


# ── ACT: one navigation step, each a NAMED affordance, never a bare guess ───
# Coordinates are the atlas targets already proven live; the details-page action
# row is located by OCR because it shifts with customer data.

_CLOSE_CUSTOMER = (1894, 176)      # the ✕ on a loaded-customer banner
_SEARCH_NAV = (50, 128)            # the persistent 'Search' top-nav item
_SETTLE_MS = int(os.environ.get("WININ_PAGE_SETTLE_MS", "2500"))


def _click_action(page, obs: PageObservation, label: str) -> bool:
    """Click a labelled button on the details-page action row (y~270)."""
    want = label.split()[0].lower()
    for t in sorted(_band(obs.tokens, *ACTION_BAND), key=lambda z: z.cx):
        if t.text.strip().lower().startswith(want):
            page.mouse.click(int(t.cx), int(t.cy))
            page.wait_for_timeout(_SETTLE_MS)
            return True
    return False


def _to_search(page, obs: PageObservation) -> bool:
    """Return to a CLEAN Customer search page from anywhere."""
    if obs.screen == "details" and _click_action(page, obs, "Back to search"):
        return True
    for x, y in (_CLOSE_CUSTOMER, _SEARCH_NAV):
        page.mouse.click(x, y)
        page.wait_for_timeout(_SETTLE_MS)
    return True


def _to_balance_history(page, obs: PageObservation) -> bool:
    return _click_action(page, obs, "Balance history")


# (from_screen, to_screen) -> action. A missing entry means "no known route":
# ensure_page fails closed rather than clicking hopefully.
_ROUTES: dict[tuple[Optional[str], str], Callable] = {
    ("details", "balance_history"): _to_balance_history,
    ("balance_history", "search"): _to_search,
    ("details", "search"): _to_search,
    ("bet_history", "search"): _to_search,
    (None, "search"): _to_search,
}


def ensure_page(page, want: str, *, expected_account: Optional[str] = None,
                max_steps: int = 3,
                tokens_fn: Optional[Callable[[Any], list]] = None) -> PageObservation:
    """THINK -> ACT -> OBSERVE until the session is provably on ``want``.

    Raises PageStateError rather than proceeding on an unconfirmed page. Reaching
    `details` is deliberately NOT routable: it requires a customer query, which is
    the search graph's job, so this never fabricates a lookup.

    ``expected_account`` is checked whenever it and the observed account are both
    known. A mismatch raises IMMEDIATELY and is never "navigated around" — being
    on the right kind of page for the wrong customer is how one customer's ledger
    gets filed under another's account.
    """
    obs = observe_page(page, tokens_fn=tokens_fn)
    for step in range(max_steps + 1):
        if expected_account and obs.account and obs.account != str(expected_account):
            raise PageStateError(
                f"page_state: WRONG CUSTOMER on {obs.screen!r} — expected account "
                f"{expected_account}, screen shows {obs.account}. Refusing (fail closed).")
        if obs.screen == want:
            if step:
                log.info("page_state: reached %r after %d step(s)", want, step)
            return obs
        if step == max_steps:
            break
        action = _ROUTES.get((obs.screen, want)) or _ROUTES.get((None, want))
        if action is None:
            raise PageStateError(
                f"page_state: on {obs.screen!r} (heading {obs.heading_text[:40]!r}), "
                f"need {want!r}, and no route exists from here. Refusing (fail closed).")
        log.info("page_state: on %r, want %r — navigating (step %d)", obs.screen, want, step + 1)
        action(page, obs)
        obs = observe_page(page, tokens_fn=tokens_fn)

    raise PageStateError(
        f"page_state: could not reach {want!r} in {max_steps} step(s); last seen "
        f"{obs.screen!r} (heading {obs.heading_text[:40]!r}). Refusing (fail closed).")
