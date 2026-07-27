"""LangGraph: scrape a customer's IWCS Balance-history ledger into the local store.

Read-only. No money moves. Flow:
  normalize_layout -> open_balance_history -> run_search -> scrape_pages
  -> verify_and_store

The scrape is the local mirror the app shows and the double-post gate trusts.
Each scraped row is reconciliation-checked against the running balance before it
is trusted (verify_running_balance); arithmetic-clean rows are 'clean', the rest
'quarantined_math'. Idempotent: re-scraping upserts by transaction_id.

Assumes the session is already on the customer's Customer-details page (the
search graph / a /verify puts it there). Navigation targets are located by OCR
label, not fixed coords, because the action-button row shifts with customer data.
"""

from __future__ import annotations

import io
import logging
import os
import tempfile
import time
from typing import Any, Optional, TypedDict

log = logging.getLogger(__name__)

MAX_PAGES = int(os.environ.get("WININ_LEDGER_MAX_PAGES", "80"))
_SETTLE_MS = int(os.environ.get("WININ_LEDGER_SETTLE_MS", "2500"))
# Page-number link positions on the normalized Balance-history pager. Both the
# arrows AND adjacent digits OCR unreliably (the digits merge into one token,
# e.g. "456"), so we click page N by its calibrated fixed position instead.
# Calibrated live 2026-07-22: page 2 @ x=89, page 3 @ x=107 → base 71, pitch 18.
PAGE_X_BASE = int(os.environ.get("WININ_LEDGER_PAGE_X_BASE", "71"))
PAGE_PITCH = int(os.environ.get("WININ_LEDGER_PAGE_PITCH", "18"))
PAGE_Y = int(os.environ.get("WININ_LEDGER_PAGE_Y", "680"))
# Tokens within this many px of PAGE_Y, and left of this x, are the pager strip.
PAGER_BAND_H = int(os.environ.get("WININ_LEDGER_PAGER_BAND_H", "16"))
PAGER_X_MAX = int(os.environ.get("WININ_LEDGER_PAGER_X_MAX", "600"))


# How far past the target date a page must reach before we trust the walk is done.
# One day of slack absorbs timezone edges and an OCR-mangled date on a single row.
_DATE_MARGIN_DAYS = int(os.environ.get("WININ_LEDGER_DATE_MARGIN_DAYS", "1"))


def _oldest_value_date(rows):
    """Oldest confidently-parsed value_date on this page, or None.

    None means "do not stop here": a page we cannot date is not evidence that we
    have gone far enough, and stopping on it would be the truncation bug again.
    """
    from datetime import datetime
    dates = []
    for r in rows:
        v = (getattr(r, "value_date", None) or "").strip()
        try:
            dates.append(datetime.strptime(v, "%m/%d/%Y").date())
        except (ValueError, TypeError):
            continue
    return min(dates) if dates else None


def _page_click_xy(page_num: int) -> tuple[int, int]:
    # LAST-RESORT fallback only (see _pager_targets): assumed base+pitch, which
    # is exactly the assumption that silently capped every scrape at 3 pages.
    return (PAGE_X_BASE + (page_num - 1) * PAGE_PITCH, PAGE_Y)


def _digit_runs(tokens) -> list[tuple[str, int, int, float]]:
    """Every consecutive-digit run in the pager strip as
    ``(digits, centre_x, y, per_char_width)``, ordered left to right.

    A run's geometry comes from its own token box: tesseract renders the pager as
    ragged tokens ("(2)", "3,", "(78)", "10)"), so a character's centre is
    interpolated across the token width. That is measured geometry, not an
    assumed pitch.
    """
    runs: list[tuple[str, int, int, float]] = []
    for t in tokens:
        if abs(t.cy - PAGE_Y) > PAGER_BAND_H or t.cx > PAGER_X_MAX:
            continue
        txt = (t.text or "").strip()
        if not txt or not any(ch.isdigit() for ch in txt):
            continue
        step = t.w / len(txt)
        i = 0
        while i < len(txt):
            if not txt[i].isdigit():
                i += 1
                continue
            j = i
            while j < len(txt) and txt[j].isdigit():
                j += 1
            centre = int(t.x + step * (i + j) / 2.0)
            runs.append((txt[i:j], centre, int(t.cy), step))
            i = j
    runs.sort(key=lambda r: r[1])
    return runs


# Horizontal nudges tried against a page link, in order, until one advances.
# The link's hit box is the DIGIT glyph, narrower than the OCR token that carries
# it: tesseract reads the link as "(2)" spanning 17px, but "(" and ")" are far
# narrower than "2", so interpolating the digit centre across equal-width
# characters lands ~2px left of the real target. Measured live 2026-07-27 on
# customer 7872259578: x=87 (the interpolated centre) never advanced across three
# runs and an 8s wait, while x=89 advanced every time. Rather than hard-code +2
# from a single customer's glyph metrics, the offset is DISCOVERED per session
# and then reused, so the walk self-calibrates to whatever the layout renders.
_PAGER_DX = (0, 2, 4, -2, 6)


def _next_arrow_candidates(page) -> list[tuple[int, int]]:
    """Click candidates for the pager's NEXT control, right-to-left.

    The next arrow beats page numbers as an advance mechanism because it means
    "one page forward" regardless of which page is current, and it does not move
    as the current-page marker shifts. Page-number targeting broke exactly there
    (live 2026-07-27): on page 1 the strip reads "1 2 3 ... 10" and resolves
    cleanly, but on page 2 the current-page "1" and the link "3" OCR as a single
    token "13", which shifts every resolved number and made page 3 unreachable —
    the walk stopped at 20 rows believing it had reached the last page.

    Candidates are the non-digit glyphs to the RIGHT of the last page number,
    which is where the next/last controls sit. Rightmost first would hit "last
    page", so they are returned nearest-first: the arrow closest to the numbers
    is "next".
    """
    from .field_locator import _tokens_from_screenshot
    path = _shot(page)
    try:
        toks = _tokens_from_screenshot(path)
    finally:
        _rm(path)
    strip = [t for t in toks
             if abs(t.cy - PAGE_Y) <= PAGER_BAND_H and t.cx <= PAGER_X_MAX]
    if not strip:
        return []
    digits_x = [t.cx for t in strip if any(c.isdigit() for c in (t.text or ""))]
    right_of = max(digits_x) if digits_x else 0
    arrows = sorted([t for t in strip if t.cx > right_of], key=lambda t: t.cx)
    return [(int(t.cx), int(t.cy)) for t in arrows]


def _click_page_link(page, cx: int, cy: int, before_ids: tuple,
                     learned_dx: Optional[int]) -> tuple[bool, Optional[int]]:
    """Click a pager link and CONFIRM the page actually changed.

    Returns ``(advanced, learned_dx)``. A click is only believed when the parsed
    transaction ids change — the same ground truth the walk already uses — so a
    swallowed or off-target click can never be mistaken for "last page". Once an
    offset works it is reused for the rest of the walk, costing one probe per
    session instead of one per page.

    Focus is re-asserted first: normalize_layout runs once at graph entry, but
    focus drifts during balance-history navigation and an unfocused window
    silently swallows the click (proven live 2026-07-27 — the identical
    coordinate was a no-op unfocused and advanced immediately after normalize).
    """
    import io as _io
    from PIL import Image as _Image
    from .ledger_parse import parse_ledger_table

    def _ids() -> tuple:
        try:
            return tuple(r.transaction_id for r in
                         parse_ledger_table(_Image.open(_io.BytesIO(page.screenshot()))))
        except Exception:
            return ()

    offsets = [learned_dx] if learned_dx is not None else list(_PAGER_DX)
    for dx in offsets:
        try:
            from .normalize_window import normalize
            normalize(os.environ.get("WININ_DISPLAY", ":99"))
        except Exception as err:   # focus is best-effort; the advance check still gates
            log.warning("ledger.pager: normalize before click failed: %s", err)
        page.mouse.click(cx + dx, cy)
        page.wait_for_timeout(_SETTLE_MS)
        if _ids() != tuple(before_ids):
            log.info("ledger.pager: advanced with dx=%+d (x=%d)", dx, cx + dx)
            return True, dx
        log.info("ledger.pager: no advance at dx=%+d (x=%d)", dx, cx + dx)
    return False, learned_dx


def _pager_targets(page) -> dict[int, tuple[int, int]]:
    """``{page_number: (x, y)}`` click targets read from the pager's OWN geometry.

    WHY (2026-07-27): the fixed base+pitch above was calibrated on pages 2 and 3
    and silently stopped working at page 4. Measured over 582 recorded scrapes,
    318 ended at exactly rows_seen=30 / pages=4 and 42 of 92 customers held
    exactly 30 rows: three real pages parsed, then a fourth click that landed
    off-target, and the repeat-guard read "did not advance" as "last page". So
    the mirror truncated every customer at ~30 transactions while reporting
    success.

    Live capture 2026-07-27 (customer 7872259578) shows why the pitch model was
    doomed: real link centres run 87, 107, 119, 131, 143, ~161, ~168, 184, 199 —
    deltas of 20/12/12/12/18/7/16/15, NOT a constant 18. Link spacing follows
    glyph width, so a fixed pitch drifts further off with every page. That same
    capture showed this customer has TEN pages, i.e. the mirror was holding 30 of
    ~100 transactions.

    Values are reconciled against the ascending page sequence, which resolves the
    two OCR ambiguities that make a naive read wrong:
      * "10)" is ONE page (10), not digits 1 and 0;
      * "(78)" is tesseract merging the ADJACENT links 7 and 8, not page 78.
    A run is accepted whole when it equals the next expected page, else split per
    digit when that continues the sequence, else skipped. Anything that cannot be
    fitted to the sequence yields no target rather than a guessed coordinate, so
    an unreadable pager fails closed instead of misclicking.
    """
    from .field_locator import _tokens_from_screenshot
    path = _shot(page)
    try:
        toks = _tokens_from_screenshot(path)
    finally:
        _rm(path)

    targets = _resolve_pages(_digit_runs(toks))
    log.info("ledger.pager: %d link(s) resolved: %s", len(targets),
             sorted(targets.items())[:12])
    return targets


def _chain_from(runs: list, start: int) -> dict[int, tuple[int, int]]:
    """Greedily extend an ascending page chain from ``runs[start]``, consuming a
    run whole when it is the next page and splitting it per digit when its digits
    continue the sequence."""
    first = runs[start][0]
    if len(first) > 2:                     # 3+ digits is never a page link here
        return {}
    out: dict[int, tuple[int, int]] = {}
    expect = int(first)
    if expect < 1:
        return {}
    for digits, centre, cy, step in runs[start:]:
        if int(digits) == expect:                       # whole run: "2", "10"
            out[expect] = (centre, cy)
            expect += 1
        elif len(digits) > 1 and all(int(d) == expect + k
                                     for k, d in enumerate(digits)):
            # merged ADJACENT links ("78" == pages 7 then 8, not page 78)
            left = centre - step * len(digits) / 2.0
            for k in range(len(digits)):
                out[expect] = (int(left + step * (k + 0.5)), cy)
                expect += 1
        else:
            break
    return out


def _resolve_pages(runs: list) -> dict[int, tuple[int, int]]:
    """Map digit runs to ``{page: (x, y)}`` via the LONGEST ascending chain.

    The chain cannot simply be anchored at page 1: the pager's first/prev arrow
    glyphs OCR as junk digits ("\\44)" -> run "44") and the CURRENT page is plain
    text rather than a link, so the readable sequence starts at 2 with noise to
    its left. Live capture 2026-07-27 read runs [44, 4, 2, 3, 4, 5, 6, 78, 9, 10]
    where only the tail 2..10 is real. Taking the longest consecutive chain
    discards the leading noise without hard-coding where the links begin.
    A chain shorter than 2 is not evidence of a pager, so it yields nothing and
    the caller records the read as unreadable rather than clicking a guess.
    """
    best: dict[int, tuple[int, int]] = {}
    for i in range(len(runs)):
        chain = _chain_from(runs, i)
        if len(chain) > len(best):
            best = chain
    return best if len(best) >= 2 else {}


class LedgerScrapeState(TypedDict, total=False):
    _run_id: Optional[str]   # process-ledger run correlation (traced wrapper)
    _seq: Optional[int]
    phone: str
    account: Optional[str]
    page: Any                 # XvfbPage
    date_from: str            # MM/DD/YYYY
    date_to: str
    max_pages: int
    rows: list                # RawLedgerRow accumulator
    pages_walked: int
    # WHY the walk ended: last_page | no_advance_after_click | empty_page |
    # pager_unreadable | max_pages. LangGraph drops keys not declared here, so
    # these must stay in the TypedDict to survive to verify_and_store.
    stop_reason: Optional[str]
    pager_links_seen: int
    # IWCS account read off the banner — audit trail for a mislabelled scrape
    observed_account: Optional[str]
    expected_account: Optional[str]   # IWCS account we must be looking at
    stop_before_date: Any             # date; stop once pages are older than this
    stored: int
    clean: int
    quarantined: int
    error: Optional[str]
    _store: Any               # injectable for tests


def _shot(page) -> str:
    b = page.screenshot()
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        fh.write(b)
        return fh.name


def _log_scrape_page(state: dict, page_num: int, png: bytes, rows: list) -> None:
    """Persist a Balance-history PAGE screenshot to the process ledger — the
    critical evidence for parse troubleshooting. NEVER deleted. No-op when the
    ledger is disabled; never fails the scrape if logging hiccups."""
    try:
        from . import process_ledger
        if not process_ledger._ledger_enabled():
            return
        rid = state.get("_run_id")
        if not rid:
            return
        cbu = sum(1 for r in rows if getattr(r, "created_by_user", None))
        process_ledger.log_step(
            run_id=rid, seq=900 + page_num, graph="ledger_scrape",
            node=f"scrape_page_{page_num}",
            state_out={"phone": state.get("phone"), "page": page_num,
                       "rows_parsed": len(rows), "with_created_by_user": cbu},
            expectations=f"balance-history results page {page_num}",
            artifacts=[{"bytes": png, "kind": "balance_history_page",
                        "source": f"page_{page_num}"}])
    except Exception as err:  # never fail the scrape because logging hiccuped
        log.warning("ledger.scrape_pages: process-ledger page write failed: %s", err)


def normalize_layout(state: LedgerScrapeState) -> LedgerScrapeState:
    if state.get("error"):
        return state
    try:
        from .normalize_window import normalize
        normalize(os.environ.get("WININ_DISPLAY", ":99"))
    except Exception as err:  # pragma: no cover
        log.warning("ledger.normalize: %s", err)
    return state


# 'Balance history' action button on the NORMALIZED customer-details page. Stable
# position (measured live 2026-07-23), so a fixed click is robust — OCR-matching
# the label was flaky (missed the token entirely, "button not found").
BALANCE_HISTORY_BUTTON = (716, 269)


def open_balance_history(state: LedgerScrapeState) -> LedgerScrapeState:
    """From Customer details, click the 'Balance history' button. Fixed-coord
    click (robust on the normalized layout) with an OCR fallback, and dismiss any
    Chrome save-password bubble FIRST so it can't intercept the click (the
    2026-07-23 "click did not land" root cause)."""
    if state.get("error"):
        return state
    from .field_locator import _tokens_from_screenshot
    from .normalize_window import _dismiss_save_password_bubble

    page = state["page"]
    display = os.environ.get("WININ_DISPLAY", ":99")
    _dismiss_save_password_bubble(display)   # clear the click-stealing bubble

    # THINK -> ACT -> OBSERVE. The old logic asked "is 'Balance history' in the
    # window TITLE?" and treated yes as "already there". On 2026-07-27 that was
    # true while the session sat on Customer search (the title persists across
    # navigation), so this node clicked at the details-page coordinate, found no
    # 'balance' token on a page that has none, and reported "button not found on
    # the details page" — a correct refusal with a misleading diagnosis, because
    # we were never on the details page at all.
    #
    # page_state reads the page from its own CONTENT (heading band y134-156),
    # routes one step at a time toward the page this node needs, and fails closed
    # naming the screen it actually saw.
    from .page_state import PageStateError, ensure_page

    # WRONG-CUSTOMER GUARD, now armed. ensure_page has always accepted an
    # expected_account and refused on mismatch, but nothing could supply the value,
    # so it never fired. The map is LEARNED from previous visits, so this is silent
    # for a customer we have not seen and strict for one we have.
    #
    # Why it matters here specifically: verify_and_store files every scraped row
    # under the REQUESTED phone, not the customer on screen. Land on the wrong
    # customer and one person's transactions are written under another's account
    # with ok=1 and no trace.
    expected = state.get("expected_account")
    if not expected:
        try:
            from .account_map import get_account_map
            expected = get_account_map().account_for(state.get("phone"))
        except Exception as err:
            log.warning("ledger: account lookup failed for %s: %s", state.get("phone"), err)
    try:
        obs = ensure_page(page, "balance_history", expected_account=expected)
    except PageStateError as err:
        state["error"] = f"ledger: {err}"
        return state

    # Record the IWCS account the grid actually belongs to. verify_and_store
    # labels rows with the REQUESTED phone, so this is the audit trail for
    # catching a mislabel; asserting it needs a phone->account map we do not have
    # yet (follow-up), but capturing it costs nothing and lands in the ledger.
    if obs.account:
        state["observed_account"] = obs.account
        # LEARN the identity IWCS itself displays, so the wrong-customer check in
        # ensure_page finally has something to assert against. Best-effort: never
        # fail a read-only scrape over a bookkeeping write.
        try:
            from .account_map import get_account_map
            get_account_map().learn(state.get("phone"), obs.account)
        except Exception as err:
            log.warning("ledger: learning account for %s failed: %s", state.get("phone"), err)
    return state


# Fixed controls on the NORMALIZED Balance-history filter page (measured live
# 2026-07-22). The page renders at a stable position after normalize_layout, so
# fixed coords are robust here — OCR-locating the pale form controls was flaky.
DATE_FROM_FIELD = (395, 349)
SHOW_BALANCES_CHECKBOX = (345, 419)
FILTER_SEARCH_BUTTON = (359, 444)
FILTER_CLEAR_BUTTON = (405, 444)


def run_search(state: LedgerScrapeState) -> LedgerScrapeState:
    """Tick Show balances and submit the filter.

    The 'Value date from' input is a masked/calendar field — clicking it opens a
    date-picker that greys the form, and a plain type only captures the first
    token. So we do NOT touch it: the default range is a sensible recent window
    (~1 month) which is exactly what the incremental cron wants. A wide initial
    sync sets date_from via set_date_range (calendar-aware) instead.
    """
    if state.get("error"):
        return state
    page = state["page"]
    page.keyboard.press("Escape")   # dismiss any stray date-picker/overlay
    page.wait_for_timeout(300)
    page.mouse.click(*FILTER_CLEAR_BUTTON)  # reset to default dates (clears stale input)
    page.wait_for_timeout(500)
    if state.get("date_from"):
        _set_date_from(page, state["date_from"])
    # Show balances → renders the running-balance columns the integrity check needs.
    page.mouse.click(*SHOW_BALANCES_CHECKBOX)
    page.wait_for_timeout(300)
    page.mouse.click(*FILTER_SEARCH_BUTTON)
    page.wait_for_timeout(_SETTLE_MS)
    from .field_locator import _tokens_from_screenshot
    path = _shot(page)
    try:
        toks = _tokens_from_screenshot(path)
    finally:
        _rm(path)
    if not any(t.text.strip().lower().startswith("transaction") for t in toks):
        state["error"] = "ledger: Balance-history results did not render after Search"
    return state


def _set_date_from(page, date_str: str) -> None:
    """Set the 'Value date from' masked field character-by-character. The field
    holds MM/DD/YYYY with a mask; select-all + retype the digits, keeping focus
    off the calendar icon (click the field's left/text area, not the icon)."""
    page.mouse.click(DATE_FROM_FIELD[0] - 35, DATE_FROM_FIELD[1])  # text area, left of icon
    page.wait_for_timeout(200)
    page.keyboard.press("ctrl+a")
    page.keyboard.press("Delete")
    for ch in date_str:
        page.keyboard.type(ch, delay=40)
    page.keyboard.press("Escape")   # close the calendar the field may have opened
    page.wait_for_timeout(200)


def scrape_pages(state: LedgerScrapeState) -> LedgerScrapeState:
    """Walk every results page: parse rows, dedup by transaction_id, click Next
    until the last page (or MAX_PAGES). Next-page arrow located by OCR."""
    if state.get("error"):
        return state
    from PIL import Image

    from .field_locator import _tokens_from_screenshot
    from .ledger_parse import parse_ledger_table

    page = state["page"]
    max_pages = int(state.get("max_pages") or MAX_PAGES)
    seen: dict[str, Any] = {}
    walked = 0
    last_ids: Optional[tuple] = None
    target_page = 2   # after parsing page 1 we try to click "2", then "3", ...
    stop_reason = "max_pages"
    pager_seen = 0
    learned_dx: Optional[int] = None     # click offset, discovered once per walk
    learned_click: Optional[tuple] = None  # the exact control that advances, reused
    for _pg in range(max_pages):
        png = page.screenshot()                       # bytes — persisted, never deleted
        try:
            rows = parse_ledger_table(Image.open(io.BytesIO(png)))
        except Exception as _err:
            log.warning("ledger.scrape_pages: parse failed on page %d: %s", _pg + 1, _err)
            rows = []
        _log_scrape_page(state, _pg + 1, png, rows)   # evidence -> winin_process_ledger
        walked += 1
        page_ids = tuple(r.transaction_id for r in rows)
        if not rows:
            stop_reason = "empty_page"
            break
        if page_ids == last_ids:
            # The click did not advance. That is NOT proof of "last page" — it is
            # exactly how the old fixed-pitch pager failed from page 4 on. Record
            # it as its own reason so a truncated scrape is visible in the run
            # ledger instead of looking like a complete one.
            stop_reason = "no_advance_after_click"
            break
        last_ids = page_ids
        for r in rows:
            seen.setdefault(r.transaction_id, r)

        # EARLY EXIT ONCE WE ARE PAST THE TARGET DATE.
        #
        # IWCS lists NEWEST FIRST, so a deposit's matching credit is never older
        # than the deposit. Once a page's OLDEST row is comfortably older than the
        # date we came for, every remaining page is older still and cannot contain
        # the match. This is a proof, not a cap -- unlike the fixed base+pitch
        # ceiling it replaces, which stopped at an arbitrary depth and called it
        # the end.
        #
        # Measured over 761 historical reconciliations, the matched credit sits at
        # median recency rank 17 (page 2), p90 44, p99 86. A fixed 7-page walk
        # therefore does ~3x the work a fresh deposit needs while still missing
        # 2.9% of old ones. Bounding by DATE fits both.
        stop_before = state.get("stop_before_date")
        if stop_before and rows:
            oldest = _oldest_value_date(rows)
            if oldest is not None and (stop_before - oldest).days > _DATE_MARGIN_DAYS:
                stop_reason = "passed_target_date"
                log.info("ledger.scrape_pages: page %d oldest=%s is past target %s "
                         "— stopping (no older page can hold the match)",
                         walked, oldest, stop_before)
                break

        # Advance using the pager's OWN measured geometry; fall back to the
        # assumed pitch only when the pager cannot be seen at all.
        targets = _pager_targets(page)
        pager_seen = max(pager_seen, len(targets))

        # Advance candidates in priority order. The NEXT ARROW is preferred: it
        # means "one page forward" whatever the current page is, so it survives
        # the current-page marker shifting the number layout. The resolved page
        # number is the fallback, and the assumed pitch the last resort. Every
        # candidate is confirmed by an actual change in transaction ids, so a
        # wrong guess costs a click, never a silent truncation.
        candidates: list[tuple[int, int]] = []
        if learned_click is not None:
            candidates.append(learned_click)
        else:
            candidates.extend(_next_arrow_candidates(page))
            if target_page in targets:
                candidates.append(targets[target_page])
            if not candidates:
                candidates.append(_page_click_xy(target_page))

        advanced = False
        for cand in candidates:
            advanced, dx = _click_page_link(page, cand[0], cand[1], page_ids,
                                            learned_dx)
            if advanced:
                learned_dx = dx
                learned_click = (cand[0] + (dx or 0), cand[1])
                break
        if not advanced:
            # Exhausted every candidate. Either the history genuinely ends here or
            # the pager changed shape; both are recorded, never assumed complete.
            stop_reason = "last_page" if targets else "pager_unreadable"
            break
        target_page += 1

    state["rows"] = list(seen.values())
    state["pages_walked"] = walked
    state["stop_reason"] = stop_reason
    state["pager_links_seen"] = pager_seen
    log.info("ledger.scrape_pages: %d unique rows across %d page(s), stop=%s, "
             "pager_links=%d", len(seen), walked, stop_reason, pager_seen)
    return state


def verify_and_store(state: LedgerScrapeState) -> LedgerScrapeState:
    from .iwcs_ledger_store import LedgerRow, get_store
    from .ledger_parse import verify_running_balance, _money_to_cents, row_shape_ok

    # Every node upstream early-returns on error but the EDGE still fires, so
    # this node is reached on every run — which makes it the right place to
    # guarantee a scrape record exists either way. Before 2026-07-27 a failed
    # scrape wrote nothing at all, so `iwcs_ledger_scrapes.ok` was 1 on all 582
    # rows and there was no denominator to compute a success rate from: a
    # customer that never synced was indistinguishable from one that synced
    # perfectly. Now a failure is recorded as ok=0 with its reason.
    if state.get("error"):
        try:
            get_store().record_scrape(
                customer_account=state.get("account") or state.get("phone"),
                customer_phone=state.get("phone"), at=_now(),
                rows_seen=len(state.get("rows") or []), rows_clean=0,
                rows_quarantined=0, pages=state.get("pages_walked", 0),
                ok=False, note=f"error={state['error']}")
        except Exception as err:      # never mask the real error with a log error
            log.warning("ledger.verify_and_store: failed-scrape record failed: %s", err)
        return state

    try:
        from .posting_ledger import get_ledger
        posting_ledger = get_ledger()
    except Exception:
        posting_ledger = None

    rows = state.get("rows") or []
    if not rows:
        state["stored"] = 0
        try:
            get_store().record_scrape(
                customer_account=state.get("account") or state.get("phone"),
                customer_phone=state.get("phone"), at=_now(), rows_seen=0,
                rows_clean=0, rows_quarantined=0,
                pages=state.get("pages_walked", 0), ok=False,
                note=f"no rows parsed; stop={state.get('stop_reason')}")
        except Exception as err:
            log.warning("ledger.verify_and_store: empty-scrape record failed: %s", err)
        return state
    # IWCS lists newest-first; verify oldest-first so the arithmetic runs forward.
    oldest_first = list(reversed(rows))
    verdicts = verify_running_balance(oldest_first)

    store = state.get("_store") or get_store()
    now = _now()
    phone = state.get("phone")
    account = state.get("account")
    ledger_rows = []
    clean = quarantined = 0
    for r, verdict in zip(oldest_first, verdicts):
        # SHAPE before arithmetic. verify_running_balance only checks the money
        # columns, so a row whose tx_type bled into value_date ("07/18/2026
        # Account", "Stake 07/21/2026" — seen live on 7872062807) could be stored
        # 'clean' while carrying a corrupt date. Dates drive the ATH +/-15min
        # match, so that is the one path to a confidently WRONG reconciliation
        # rather than an honest refusal. A misshapen row is quarantined, never
        # trusted, and never silently dropped.
        ok_shape, shape_why = row_shape_ok(r)
        if not ok_shape:
            log.warning("ledger.verify: row %s failed shape check (%s) — quarantining",
                        r.transaction_id, shape_why)
            verdict = "quarantined_parse"
        if verdict == "clean":
            clean += 1
        else:
            quarantined += 1
        # is_ours: did WE post this? Match the IWCS row's Reference (the journal
        # ref IWCS assigned) against a committed entry in OUR posting ledger.
        # NOT a self-lookup against the mirror (that was circular). Posting
        # ledger empty (nothing posted yet) → is_ours=0, which is correct.
        is_ours = 0
        try:
            if r.reference and posting_ledger.find_by_ledger_ref(r.reference):
                is_ours = 1
        except Exception:
            is_ours = 0
        ledger_rows.append(LedgerRow(
            customer_account=account or (phone or "unknown"),
            customer_phone=phone,
            transaction_id=int(r.transaction_id),
            value_date=r.value_date, tx_type=r.tx_type, reference=r.reference,
            ext_reference=r.ext_reference, description=r.description,
            created_by_user=r.created_by_user, ccy=r.ccy,
            debit_cents=_money_to_cents(r.debit_amount) or 0,
            credit_cents=_money_to_cents(r.credit_amount) or 0,
            current_balance_cents=_money_to_cents(r.current_balance),
            trading_balance_cents=_money_to_cents(r.trading_balance),
            reconciled=verdict, is_ours=is_ours, scraped_at=now,
        ))
    stored = store.upsert_rows(ledger_rows)
    # The note carries WHY the walk ended and how many page links the pager
    # actually showed, so a truncated scrape is auditable from the run ledger
    # alone — that is what made the 30-row ceiling invisible for 582 runs.
    store.record_scrape(customer_account=account or phone, customer_phone=phone,
                        at=now, rows_seen=len(ledger_rows), rows_clean=clean,
                        rows_quarantined=quarantined, pages=state.get("pages_walked", 0),
                        ok=True,
                        note=f"stop={state.get('stop_reason')} "
                             f"pager_links={state.get('pager_links_seen', 0)}")
    state["stored"] = stored
    state["clean"] = clean
    state["quarantined"] = quarantined
    return state


def _rm(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _now() -> float:
    return time.time()


def build_ledger_scrape_graph():
    from langgraph.graph import END, StateGraph
    b = StateGraph(LedgerScrapeState)
    from .process_ledger import instrument_builder
    instrument_builder(b, "ledger_scrape")   # per-node process ledger (WININ_PROCESS_LEDGER)
    for name, fn in [
        ("normalize_layout", normalize_layout),
        ("open_balance_history", open_balance_history),
        ("run_search", run_search),
        ("scrape_pages", scrape_pages),
        ("verify_and_store", verify_and_store),
    ]:
        b.add_node(name, fn)
    b.set_entry_point("normalize_layout")
    b.add_edge("normalize_layout", "open_balance_history")
    b.add_edge("open_balance_history", "run_search")
    b.add_edge("run_search", "scrape_pages")
    b.add_edge("scrape_pages", "verify_and_store")
    b.add_edge("verify_and_store", END)
    return b.compile()


# ─── Targeted double-post check (no pagination) ──────────────────────────────
# The reliable way to ask "was this deposit already made?" is NOT to scrape the
# whole ledger, but to FILTER Balance history by our Ext. reference (or the IWCS
# Transaction ID). The filter returns only the matching rows — 0 = safe to post,
# >=1 = already posted, refuse. Fixed field coords on the normalized page.
EXT_REF_FIELD = (450, 397)
TXN_ID_FIELD = (450, 373)


def check_deposit_posted(page, *, ext_reference: Optional[str] = None,
                         transaction_id: Optional[str] = None) -> dict:
    """Read-only: filter Balance history by ext_reference / transaction_id and
    report whether a matching CREDIT row exists. Assumes the session is on the
    customer's details or Balance-history page. Never moves money.

    Returns {ok, found, rows, error}. `found=True` means the deposit is already
    in IWCS → the caller (double-post gate) must REFUSE. On any failure to read
    conclusively, ok=False → the gate fails closed (treat as 'cannot confirm')."""
    from PIL import Image

    from .field_locator import _tokens_from_screenshot
    from .ledger_parse import parse_ledger_table
    from .normalize_window import normalize

    if not ext_reference and not transaction_id:
        return {"ok": False, "found": False, "rows": [], "error": "no ext_reference/transaction_id"}

    try:
        normalize(os.environ.get("WININ_DISPLAY", ":99"))
        # Ensure we're on Balance history.
        st: LedgerScrapeState = {"page": page}
        open_balance_history(st)
        if st.get("error"):
            return {"ok": False, "found": False, "rows": [], "error": st["error"]}

        page.keyboard.press("Escape")
        page.wait_for_timeout(200)
        page.mouse.click(*FILTER_CLEAR_BUTTON)   # reset every field
        page.wait_for_timeout(500)
        target = TXN_ID_FIELD if transaction_id else EXT_REF_FIELD
        value = transaction_id or ext_reference
        page.mouse.click(*target)
        page.keyboard.press("ctrl+a")
        page.keyboard.type(str(value), delay=30)
        page.mouse.click(*SHOW_BALANCES_CHECKBOX)
        page.wait_for_timeout(200)
        page.mouse.click(*FILTER_SEARCH_BUTTON)
        page.wait_for_timeout(_SETTLE_MS)

        path = _shot(page)
        try:
            toks = _tokens_from_screenshot(path)
            rows = parse_ledger_table(Image.open(path))
        finally:
            _rm(path)
        # A confident "no records" reading is a valid, safe result (not found).
        joined = " ".join(t.text.lower() for t in toks)
        if "no records" in joined and not rows:
            return {"ok": True, "found": False, "rows": [], "error": None}
        if not any(t.text.strip().lower().startswith("transaction") for t in toks):
            return {"ok": False, "found": False, "rows": [],
                    "error": "results did not render; cannot confirm"}
        # Match rows whose ext_reference / transaction_id equals the query.
        matched = []
        for r in rows:
            if transaction_id and r.transaction_id == str(transaction_id):
                matched.append(r)
            elif ext_reference and (r.ext_reference or "").strip() == str(ext_reference):
                matched.append(r)
        return {"ok": True, "found": bool(matched),
                "rows": [r.__dict__ for r in matched], "error": None}
    except Exception as err:
        return {"ok": False, "found": False, "rows": [], "error": str(err)}
