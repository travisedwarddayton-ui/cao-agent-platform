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


def _page_click_xy(page_num: int) -> tuple[int, int]:
    # Pages 1..10 render left-to-right at a fixed pitch; beyond 10 the window
    # scrolls (handled by the caller falling back / stopping).
    return (PAGE_X_BASE + (page_num - 1) * PAGE_PITCH, PAGE_Y)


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

    def _landed() -> bool:
        return "Balance history" in " ".join(page.list_windows())

    if _landed():
        return state  # already there

    display = os.environ.get("WININ_DISPLAY", ":99")
    _dismiss_save_password_bubble(display)   # clear the click-stealing bubble

    # 1) Fixed coordinate — reliable on the normalized details page.
    page.mouse.click(*BALANCE_HISTORY_BUTTON)
    page.wait_for_timeout(_SETTLE_MS)
    if _landed():
        return state

    # 2) OCR fallback — locate a 'Balance' token on the action-button row.
    path = _shot(page)
    try:
        toks = _tokens_from_screenshot(path)
    finally:
        _rm(path)
    bal = [t for t in toks
           if t.text.strip().lower().startswith("balance") and 250 < t.cy < 290]
    if not bal:
        state["error"] = "ledger: 'Balance history' button not found on the details page"
        return state
    b = bal[0]
    page.mouse.click(int(b.cx) + 20, int(b.cy))
    page.wait_for_timeout(_SETTLE_MS)
    if not _landed():
        state["error"] = "ledger: click did not land on Balance history"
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
        if not rows or page_ids == last_ids:
            break   # empty page, or Next didn't advance → last page reached
        last_ids = page_ids
        for r in rows:
            seen.setdefault(r.transaction_id, r)
        # Advance by clicking page target_page at its calibrated fixed position
        # (digits+arrows OCR unreliably; positions are stable). The row-change
        # guard on the next iteration detects the last page. Pages beyond 10
        # need the window to scroll — stop there (10 pages = 100 txns is plenty
        # for the recent-window scrape; a wider need is a separate concern).
        if target_page > 10:
            break
        page.mouse.click(*_page_click_xy(target_page))
        page.wait_for_timeout(_SETTLE_MS)
        target_page += 1

    state["rows"] = list(seen.values())
    state["pages_walked"] = walked
    log.info("ledger.scrape_pages: %d unique rows across %d page(s)", len(seen), walked)
    return state


def verify_and_store(state: LedgerScrapeState) -> LedgerScrapeState:
    if state.get("error"):
        return state
    from .iwcs_ledger_store import LedgerRow, get_store
    from .ledger_parse import verify_running_balance, _money_to_cents
    try:
        from .posting_ledger import get_ledger
        posting_ledger = get_ledger()
    except Exception:
        posting_ledger = None

    rows = state.get("rows") or []
    if not rows:
        state["stored"] = 0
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
        if verdict == "clean":
            clean += 1
        elif verdict == "quarantined_math":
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
    store.record_scrape(customer_account=account or phone, customer_phone=phone,
                        at=now, rows_seen=len(ledger_rows), rows_clean=clean,
                        rows_quarantined=quarantined, pages=state.get("pages_walked", 0),
                        ok=True)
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
